// Facts (design 2.1, 2.7): everything next() reads, loaded from the mirror, checks, merges, own_pushes, tasks and
// questions. Reads only kept tables and the core's own, through the data modules: one wave of reads per kind of fact for
// many items. The pure parts (accepted heads, the CI summary, review cover, pauses, pods) are exported; runner routes are
// in src/runner/core-route.ts. T1.4.
import { currentPlan } from "../task/plan.ts";
import { MERGE_LIMIT_DEFAULTS } from "../merge/day-limit.ts";
import type { Db } from "../db/index.ts";
import {
  AUTO_RULE, automatic, startedByPerson, BUILD_CHECK_NAME, ciSettleBoundMs, forkApprovalKey, isStuckRestartKey, itemId, noCheckReported, refs, runsAs, type AfterUpdate, type BuildCheck, type CiFacts, type CiState, type EventLine, type FailingTest, type Facts, type IssueFacts, type ItemKey, type ItemRow,
  type Ignored, type Landing, type LinkFacts, type OffDefaultPin, type WaitLink, type LiveTasks, type MergeFacts, type Pause, type PodFacts, type PrFacts, type RepinFacts, type ReviewFacts, type RunnerFacts, type CloseRefused, type PacedEffect, type Wait,
} from "./contract.ts";
import { DIFF_UNREAD_MAX, HARNESS_KINDS, HEALTH_LAYERS, INFRA_BACKOFF_MS, isIssueReview, TASK_KINDS, type HealthLayer, type Task, type TaskKind, type TaskSpec } from "../task/contract.ts";
import { REVIEW_READ_RETRY_MS } from "../stages/registry.ts";
import type { EffectRow } from "../effects/contract.ts";
import { retired } from "../data/effects/index.ts";
import { pacedResultOf } from "../effects/paced.ts";
import { ciTimesMsOf, effectsOf, medianMs, p95Ms, eventApplied, eventLines, latestInstructions, loadItemRows, openQuestion } from "../data/item/index.ts";
import { liveRuns, liveSessions, liveTasksMany, tasksOf, triesAt, unplacedRunTasks } from "../data/task/index.ts";
import { loadChecks, loadCommentStats, loadCommits, loadFiles, loadGates, loadItemReads, loadItems, loadLatestMainHeads, loadMainCi, loadPrMirror, loadRepos } from "../data/mirror/index.ts";
import type { ItemOf, MainHeadSummary } from "../data/mirror/types.ts";
import { classifyRun, loadSettled } from "../data/triage/index.ts";
import type { Settled } from "../data/triage/types.ts";
import { isTypeLabel, sameLabel } from "../core/item-rules.ts";
import { loadMadePushes, loadStageLimits, loadTrackedRepos, loadTrips, OUTSIDE_SURGE_KEY, readConfig, REPO_SETTINGS, settingKey } from "../data/control/index.ts";
import { mergeBreakerKey } from "./merge-breaker.ts";
import { countMerges, loadBatches, loadBatchMembership, loadEjectionsAt, loadMainFailures, loadReleasedHeads, loadRequiredCheckNames, loadRunApprovals, RUNS_DENIED, runsSig, type CheckFailures, type MainFailures, type RunApproval } from "../data/merge/index.ts";
import type { CarPlace } from "../merge/train/events.ts";
import { loadOwnLogins, loadPermissions, permKey } from "../data/access/index.ts";
import { BUILD_CHECK_STEP, ciRunKey, loadCiRunsAt, loadEnvs, loadTasks, loadStepTasks, loadWorkspaces, POD_STATES, type EnvRecord, type TaskRecord, type WorkspaceStateName } from "../data/build/index.ts";
import { readBuildTest, readKnownBuild, type BuildTestRead, type KnownBuildRead } from "../task/build-check.ts";
import { buildManifestOf, repoToolchain } from "../build/toolchain-choice.ts";
import type { MadePush } from "../data/control/types.ts";
import { envSettings, sessionEnvProblem, workspaceSlotsOf } from "../build/envs.ts";
import { idleReady } from "../build/workspace-idle.ts";
import { promisedSlots, sessionEnvs, unplacedRuns } from "../build/slot-promises.ts";
import { isOutsideAuthor, loadInsiders } from "../data/intake/index.ts";
import { optionalChecksOf } from "../optional-checks.ts";
import { optionalMatcher } from "../core/optional-checks.ts";
import { CI_CHECK_NAME, CI_RERUN_ID } from "../autoci/report.ts";
import { GATE_CHECK } from "../task/ci-logs.ts";
import { recalledRequired } from "../merge/required-checks.ts";
import { repoHasNoCi, reposWithNoCi } from "../merge/no-ci.ts";
import { mainMark } from "../merge/ci-state.ts";
import { flakeConfig, knownFlakesIn, testsOf } from "../merge/flakes.ts";
import { exec, fixupDir, Git } from "../github/git.ts";
import { isAncestor } from "../deps/history.ts";
import { SHARED_NAME } from "../sandbox/command.ts";
import { readTested, type TestedRead } from "../task/kinds/ci-fix.ts";
import { sensitiveReader, type SensitiveRead } from "../core/sensitive-read.ts";
import { mergeCallLive } from "../merge/adapter.ts";
import { heldBy, instructionsOf, instructs, readReviewIds, REVIEW_READ_FAILURES, standingReviews, takeoverClock, type WriterReview } from "../merge/changes-requested.ts";
import { takeoverAtOf, takeoverRan } from "../task/takeover-text.ts";
import { roundOwnDiffs, type OwnDiffReader } from "../task/review/own-diffs.ts";
import { headReadKey, knownHeadRead, noNewFailures, readHead, type HeadRead } from "../mainci/no-new.ts";
import { infraOnly, unrelatedTests } from "../task/ci-triage.ts";
import type { Reading } from "../task/ci-logs.ts";
import { mainNow, redMainHead, redMainIntentKey, redMainState, type MainNow, type RedMainState } from "./red-main.ts";
import { AUTOREPIN_TRIGGER, implementedCloseKey } from "./next.ts";
import type { RepinTarget } from "../task/kinds/repin-manifest.ts";
import { repinPin, type RepinPin } from "../task/kinds/autorepin.ts";
import { findCycle, linkIgnored, loadLinks, loadPrDeps, loadRepoDeps, loadWaitGraph, type ItemLink, type WaitEdge } from "../data/deps/index.ts";
import { depsReadState, readsDeps, slugsOf, touchesManifests } from "../deps/policy.ts";
import { changedFrom, pinCheck, pinCommit } from "../deps/on-default.ts";
import type { DepPin } from "../deps/reader.ts";
import { layerHealthy } from "../effects/infra.ts";
import { loadCoreHealth } from "../runner/core-health.ts";
import { aheadFor, ownRunner, runnerRoute, viewFor } from "../runner/core-route.ts";
import { loadQuiet } from "../data/security/index.ts";
import { ownerOf } from "../owners.ts";
import { isFork } from "../github/pushable.ts";
import { githubIdentity, plainLogin } from "../github/identity.ts";
import { loadLanding, type LandingRefusal, type Resolution } from "../data/landing/index.ts";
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
   * Set by the reducer: inside a transaction the loader reads no GitHub or git (a head's failed logs, the diffs of unseen
   * commits) it does not hold already. It answers as for a read not yet made and hands the read here, by key, to run after
   * the commit; the item is then reduced again. Unset, the loader reads in place.
   */
  readLater?: (key: string, read: () => Promise<unknown>) => void;
};

let realSensitive: SensitiveRead | null = null;
let realTested: TestedHolds | null = null;
let installed: Partial<FactsDeps> = {};
const realLayerHealthy = (layer: HealthLayer, db: Db): Promise<boolean> => layerHealthy(layer, db);
const realDeps = (): FactsDeps => ({ layerHealthy: realLayerHealthy, ownDiffs: roundOwnDiffs, readHead, tested: (realTested ??= gitTested()), startsUnder: gitStartsUnder(), pins: new Map(), sensitive: (realSensitive ??= sensitiveReader()), knownBuild: readKnownBuild, reviewIds: readReviewIds, ...installed });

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
 * last reason and when it is read again (INFRA_BACKOFF_MS). In memory, as the reasons are: a restart reads the head again.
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
export async function prefetchSensitive(db: Db, item: ItemKey, o: { ruleMayApprove?: boolean; deps?: Partial<FactsDeps>; now?: string } = {}): Promise<void> {
  const [rows, prs] = await db.together(() => Promise.all([loadItemRows(db, [item]), loadPrMirror(db, [item])]));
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
export async function prefetchReads(db: Db, item: ItemKey, o: { deps?: Partial<FactsDeps> } = {}): Promise<Map<string, Reading>> {
  const out = new Map<string, Reading>();
  if (db.inTransaction()) return out;
  const deps: FactsDeps = { ...realDeps(), ...o.deps };
  const key = keyOf(item);
  const [rows, prs, approvals, repos] = await db.together(() => Promise.all([
    loadItemRows(db, [item]), loadPrMirror(db, [item]), loadRunApprovals(db, [item]), loadRepos(db, { names: [item.repo] }),
  ]));
  const row = rows.get(key), pr = prs.get(key)?.item, head = pr?.head_oid;
  if (row?.kind !== "pr" || !pr || !head || pr.state !== "OPEN") return out;
  const readHead: HeadRead = async (d, repo, h) => {
    const r = await deps.readHead(d, repo, h);
    out.set(headReadKey(repo, h), r);
    return r;
  };
  const ci = await ciFacts(db, item, head, null, { readHead });
  // Whether a head in a repo with no CI has the build AutoCraft runs as its check (GitHub).
  if (row.goal === "merge" && ci.total === 0 && (await repoHasNoCi(db, item.repo))) await readKnownBuildInto(deps.knownBuild, item.repo, head, buildManifestOf((await repoToolchain(db, item.repo)).toolchain));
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
const readCode = (t: Task): boolean => t.kind === "review" && t.state === "done" && (t.outcome === "replied" || t.outcome === "needs-decision" || t.outcome === "nothing-to-do");

/**
 * Checks 8–11 from the item's tasks. `fullCovered`: a full review done since the goal started; every later head is either
 * our own pushes or author commits a delta review accepted (else check 8 comes first). `finalCovered`: a final, full or
 * accepted delta review at a head the current head is reached from by our own pushes alone: our fix-up after it owes no
 * new review (owner, 11-26). `reviewDone`: goal review, a full review done since the goal started gave its recommendation.
 * `aheadOfMirror`: the accepted head is our push the mirror has not seen yet (next() waits for the mirror). `readAt` is the start
 * of the mirror's last read of the item: once it is after our push and the head is still under it, someone removed the push.
 */
export function reviewFacts(row: ItemRow, head: string, tasks: readonly Task[], edges: readonly OwnEdge[], readAt?: string | null): ReviewFacts {
  const since = row.started?.at ?? null;
  const reviews = tasks.filter((t) => readCode(t) && (since === null || t.createdAt >= since)).sort((a, b) => b.id - a.id);
  const full = reviews.filter((t) => t.scope === "full");
  const covers = (t: Task) => { const h = coveredHead(t); return h !== null && reachedByOwn(edges, h, head); };
  const final = reviews.filter((t) => (t.scope === "final" || t.scope === "full" || (t.scope === "delta" && t.result?.accepted === true)) && covers(t));
  return {
    headAccepted: acceptedBy(edges, row.acceptedHead, head, readAt),
    aheadOfMirror: aheadOfMirror(edges, row.acceptedHead, head, readAt),
    ownPushUndone: ownPushUndone(edges, row.acceptedHead, head, readAt),
    fullCovered: full.length > 0,
    fullHeads: full.flatMap((t) => { const h = coveredHead(t); return h ? [h] : []; }),
    finalCovered: final.length > 0,
    reviewDone: row.goal === "review" && full.some((t) => t.outcome === "replied"),
    lastReviewTaskId: reviews[0]?.id ?? null,
    recommendation: reviews[0]?.result?.recommendation ?? null,
    ...(reviews[0]?.result?.uncovered?.length && { uncovered: { taskId: reviews[0].id, files: reviews[0].result.uncovered } }),
  };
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
 * Whether the issue's review is an investigation (IssueFacts.investigates): a type label on the GitHub issue decides first (the bug
 * label is a bug, any other type label is not), else the settled label of the current classification run; and whatever the labels
 * say, an investigation a person asked for since the item was started keeps the item investigating (its retries, a failed twice).
 */
export function issueInvestigates(o: { labels: readonly string[]; settled: string | null; row: ItemRow; tasks: readonly Task[] }): boolean {
  const since = o.row.started?.at ?? null;
  if (o.tasks.some((t) => t.kind === "review" && t.scope === "investigate" && t.requestedBy !== null && (since === null || t.createdAt >= since))) return true;
  const typed = o.labels.find(isTypeLabel);
  if (typed) return sameLabel(typed, BUG_LABEL);
  return o.settled !== null && sameLabel(o.settled, BUG_LABEL);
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
 * any step ran (no environment can take it), and `layer` is where it failed (the network for a failed fetch, else the pod layer),
 * with whether that layer's health check passes now. Nothing when the check is not failing, or is on the repo's optional list.
 */
async function ownCiAt(db: Db, item: ItemKey, head: string, sum: Pick<CiFacts, "failingChecks">, checks: readonly StoredCheck[], o: { effects: readonly EffectRow[]; triesSince: string | null; healthy: (l: HealthLayer) => Promise<boolean> }): Promise<{ running?: true; unrun?: NonNullable<CiFacts["ownCiUnrun"]> }> {
  const shown = checks.find((c) => c.name === CI_CHECK_NAME && c.state === "failure");
  if (!sum.failingChecks.includes(CI_CHECK_NAME) || !shown) return {};
  const at = { repo: item.repo, number: item.number, head };
  const run = (await loadCiRunsAt(db, [at])).get(ciRunKey(at));
  if (!run) return {};
  if (run.state === "active" || (shown.conclusion !== undefined && run.conclusion !== null && run.conclusion !== shown.conclusion)) return { running: true };
  if (run.superseded || run.conclusion === null || !UNRUN_CONCLUSIONS.has(run.conclusion) || !run.endedAt) return {};
  const task = run.taskId === null ? undefined : (await loadTasks(db, [run.taskId])).get(run.taskId);
  const reason = (run.summary ?? "").split("\n")[0]!.trim().replace(/\.$/, "").slice(0, 300) || "the build could not run";
  const tries = o.effects.filter((e) => e.effect.kind === "rerun-failed" && e.effect.head === head && (o.triesSince === null || e.createdAt > o.triesSince)).length;
  const bad = task?.results.find((r) => r.exitCode !== 0 || r.timedOut || r.oomKilled);
  const layer = bad && !bad.oomKilled && task?.plan.find((p) => p.name === bad.step)?.network === "fetch" ? "network" : "pod";
  return { unrun: { reason, at: run.endedAt, tries, layer, layerHealthy: await o.healthy(layer), ...(task?.state === "failed" && task.results.length === 0 ? { noEnv: true as const } : {}) } };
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
  const r = last.result as { runs?: unknown; rerun?: unknown; ciRun?: unknown } | null;
  // `ciRun`: the AutoCraft CI run the restart ran again, beside the workflow runs it reran.
  const ci = typeof r?.ciRun === "number" ? 1 : 0;
  return { sent: sent.length, last: { state: last.state, at: last.doneAt ?? last.createdAt, runs: typeof r?.runs === "number" ? r.runs : null, rerun: Array.isArray(r?.rerun) ? r.rerun.length + ci : null, error: last.error } };
}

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
 * Where the merge train last placed the PR at `head`, as its `ci` wait keeps it (next.ts mergeHold writes the place the reducer
 * read from a `car-place` event): the close rule's wait while it waits in the queue, or its car's place while it is still in that
 * car (`car`: MergeFacts.batch). Null when the wait holds none.
 */
export function placeOf(row: ItemRow, head: string, car: number | null): CarPlace | null {
  const w = row.wait;
  if (w?.kind !== "ci" || w.detail.head !== head) return null;
  if (car === null && w.ref.startsWith("queue:") && w.detail.close) return { in: "queue", wait: w.detail.close };
  const c = w.detail.car;
  if (car !== null && w.ref === refs.batch(car) && c) return { in: "car", car, index: c.index, of: c.of, minutesLeft: c.minutesLeft };
  return null;
}

/** The fork-run facts at a head from ci_run_approvals: runs waiting, and the identity's approval refused (RUNS_DENIED). */
/** The batch PR's running and total checks at the batch commit (MergeFacts.batch.ci); none while no checks are stored there. */
function batchCi(stored: { head_oid: string; overall: string; checks: string | StoredCheck[] | null } | undefined, commit: string | undefined, optional: readonly string[]): { ci?: { running: number; total: number } } {
  if (!stored || !commit) return {};
  const sum = ciSummary({ head: commit, optional, noCi: false, approvedRunsPending: false, stored: { head: stored.head_oid, overall: stored.overall, checks: parseStoredChecks(stored.checks) } });
  return sum.total > 0 ? { ci: { running: sum.running, total: sum.total } } : {};
}

function forkRuns(a: RunApproval | undefined, head: string): { awaiting: boolean; denied: { at: string; reason: string } | null } {
  if (!a || a.head !== head) return { awaiting: false, denied: null };
  return { awaiting: a.runs.length > 0, denied: RUNS_DENIED in a.failed ? { at: a.checkedAt, reason: "GitHub refused the approval of the workflow runs" } : null };
}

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
type RepoReads = { heads: (repo: string) => Promise<MainHeadSummary[]>; red: (repo: string) => Promise<RedMainState> };

function loadCache(db: Db): RepoReads {
  const heads = new Map<string, Promise<MainHeadSummary[]>>(), red = new Map<string, Promise<RedMainState>>();
  return {
    heads: (repo) => heads.get(repo) ?? heads.set(repo, loadMainCi(db, { repos: [repo] }).then((m) => m.get(repo) ?? [])).get(repo)!,
    red: (repo) => red.get(repo) ?? red.set(repo, redMainState(db, repo)).get(repo)!,
  };
}

async function fromDefault(db: Db, reads: RepoReads, item: ItemKey, head: string, failing: FailingTest[], current: string | null, nowMs: number, deps: Pick<FactsDeps, "readHead" | "tested">, later?: (read: () => Promise<unknown>) => void): Promise<Pick<CiFacts, "fromDefault" | "onDefault">> {
  const repo = item.repo;
  if (!current || !failing.length) return {};
  const rows = await reads.heads(repo);
  const now = rows.find((h) => h.head_sha === current);
  if (!now) return {};
  const compare = (base: string): Promise<boolean | "unknown"> => noNewFailures(db, repo, { head, base }, failing, null, nowMs, deps.readHead, { byName: true });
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
async function noNew(db: Db, repo: string, head: string, failing: FailingTest[], failingChecks: string[], redMain: FailingTest[] | null, read: HeadRead, inTx: Parameters<typeof noNewFailures>[7] = {}): Promise<boolean | "unknown"> {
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
async function triageAt(db: Db, repo: string, sum: Pick<CiFacts, "head" | "state" | "running" | "failingChecks" | "transient">, prFiles: string[]): Promise<Partial<Pick<CiFacts, "transient" | "flakyTests" | "knownFlakes">>> {
  if (sum.state !== "red" || sum.running > 0 || sum.transient) return {};
  const read = await knownHeadRead(db, repo, sum.head);
  if (!read) return {};
  if (infraOnly(read, sum.failingChecks)) return { transient: true };
  const flaky = unrelatedTests(read, sum.failingChecks, prFiles);
  const cfg = await flakeConfig(db, Date.now());
  const known = cfg.reruns > 0 ? await knownFlakesIn(db, repo, testsOf(read, sum.failingChecks), cfg) : null;
  return { ...(flaky.length ? { flakyTests: flaky } : {}), ...(known ? { knownFlakes: { entries: known.map((t) => t.id), reruns: cfg.reruns } } : {}) };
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
 * Reads the pins of an item's live autorepins from GitHub while it waits `github` on an upstream (the registered poll), outside
 * any transaction; the reducer passes them in as FactsDeps.pins, by upstream id. Empty for an item in any other wait. A failed
 * read gives no reading, so the wait's last one stands and the next poll reads again.
 */
export async function readPins(db: Db, item: ItemKey, o?: { read?: (db: Db, target: RepinTarget) => Promise<RepinPin> }): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  const row = (await loadItemRows(db, [item])).get(keyOf(item));
  if (!row || row.wait?.kind !== "github" || row.wait.detail.what !== "upstream") return out;
  const read = o?.read ?? ((d: Db, t: RepinTarget) => repinPin(d, t));
  const live = (await liveTasksMany(db, [item])).get(keyOf(item)) ?? [];
  for (const r of repinsOf([...live, ...row.requests])) {
    const key = itemId(r.upstream);
    if (out.has(key)) continue;
    const pin = await read(db, { ref: { owner: null, name: r.upstream.repo, number: r.upstream.number }, via: r.via }).catch(() => null);
    if (pin) out.set(key, pin.state === "wait" ? pin.why : null);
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
 * seeding or ready and running or about to run something, below its pool size: workspaceSlotsOf, under cluster capacity what fits now),
 * or the item's live pushing session already holds a ready workspace (`pool.holds`), which its next task reuses. A read-only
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
 * The workspace states that hold a slot of the session environment: requested ones too, which start as soon as they can. A ready
 * one holds it only while it runs or is about to run something (src/build/workspace-idle.ts): the launcher parks an idle one when
 * another waits for its slot.
 */
const SLOT_STATES: WorkspaceStateName[] = ["requested", ...POD_STATES];

/**
 * The session environment's slot use for podsOf at `nowMs`: the workspaces that hold a slot (SLOT_STATES, less the idle ready
 * ones), plus the claimed model runs that have none yet (a run's workspace is recorded only once it is ready) and whose session
 * holds no workspace counted already (src/build/slot-promises.ts promisedSlots); and, only when no slot is free, the items whose live pushing session holds a ready one (by `<repo>#<n>`). Availability is a read: a
 * claim checks it again inside its write transaction (workspaceSlotFree), so task jobs claiming at once cannot over-claim. The
 * workspace launcher keeps the slots promised to those runs free from workspaces that are not an item session's.
 * `readyAt`: per repo, when its newest ready workspace got ready.
 */
export async function workspacePool(db: Db, envs: readonly EnvRecord[], nowMs: number): Promise<{ active: number; holders: Set<string>; readyAt: Map<string, string> }> {
  const session = sessionEnvs(envs);
  if (session.length !== 1) return { active: 0, holders: new Set(), readyAt: new Map() };
  const env = session[0]!;
  const slots = workspaceSlotsOf(env);
  // One wave: a claim reads it under the workspace slots' domain, which every other claim waits for.
  const [workspaces, runs, sessions, runTasks] = await db.together(() => Promise.all([
    loadWorkspaces(db, { env: env.id, states: SLOT_STATES }), liveRuns(db), liveSessions(db), unplacedRunTasks(db),
  ]));
  const all = [...workspaces.values()];
  const readyAt = new Map<string, string>();
  for (const w of all) if (w.state === "ready" && w.state_at && w.state_at > (readyAt.get(w.repo) ?? "")) readyAt.set(w.repo, w.state_at);
  // The items whose live pushing session holds a ready workspace among all the rows (idle ones too): their next task reuses it.
  const holders = (): Set<string> => {
    const ready = new Set(all.filter((w) => w.state === "ready").map((w) => String(w.id)));
    return new Set(sessions.filter((s) => s.form === "push" && s.workspaceId !== null && ready.has(s.workspaceId)).map((s) => keyOf(s.item)));
  };
  const unplaced = unplacedRuns(runs);
  // Leaving idle ready workspaces out matters only once the count could reach the slots: below that, skip the idle check.
  const idle = all.some((w) => w.state === "ready") && all.length + unplaced.length >= slots ? await idleReady(db, env.id, nowMs) : new Set<number>();
  const rows = all.filter((w) => !idle.has(w.id));
  const active = rows.length;
  if (active >= slots) return { active, holders: holders(), readyAt };
  if (active + unplaced.length < slots) return { active: active + unplaced.length, holders: new Set(), readyAt };
  const used = active + promisedSlots(rows, unplaced, sessions, runTasks);
  return { active: used, holders: used >= slots ? holders() : new Set(), readyAt };
}

/**
 * Whether a model task of `item` may take a workspace now (podsOf's workspace fact for a pushing task, its readOnly fact for
 * any other, read afresh). A claim calls it inside its write transaction under the workspace slots' domain (WORKSPACE_SLOTS),
 * which every claim of a slot takes, so it sees every claim before it: one round trip there. `envs`: the enabled environments
 * (sessionEnvironments), read before that transaction, since no claim changes them.
 */
export async function workspaceSlotFree(db: Db, item: ItemKey, nowMs: number, pushes = true, envs?: readonly EnvRecord[]): Promise<boolean> {
  envs ??= await sessionEnvironments(db, nowMs);
  const pool = await workspacePool(db, envs, nowMs);
  const pods = podsOf(envs, { active: pool.active, holds: pool.holders.has(keyOf(item)) });
  return pushes ? pods.workspace : pods.readOnly ?? pods.workspace;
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
const nextDayOf = (now: string): string => new Date(Date.parse(dayStartOf(now)) + 86_400_000).toISOString();
/**
 * The pins read at `head` whose commit is not known to be on its tracked repo's default branch (OnDefault), one per repo and
 * commit: only those the head changes compared with the default branch's own pins (`base`, changedFrom), so a pin the default
 * branch has too holds nothing, and without those a person ignored: a pin `ignore` at this head, or the ignored manifest link
 * (of this head) that names the same commit or branch.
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

/** The facts of many items in one wave of reads (re-checks, the sweep), by `<repo>#<n>`. Items loadFacts gives null for are left out. */
export async function loadFactsMany(db: Db, items: ItemKey[], now: string, depsIn?: Partial<FactsDeps>): Promise<Map<string, Facts>> {
  const out = new Map<string, Facts>();
  if (!items.length) return out;
  const deps: FactsDeps = { ...realDeps(), ...depsIn };
  const nowMs = Date.parse(now);
  const uniq = [...new Map(items.map((k) => [keyOf(k), k])).values()];
  const repoNames = [...new Set(uniq.map((k) => k.repo))];

  // Wave 1: the rows and what every item reads.
  const [rows, tracked, repoRows, latestMain, live, optionalOf, noCi, trips, limits, cfg, links, repoDeps] = await db.together(() => Promise.all([
    loadItemRows(db, uniq), loadTrackedRepos(db, repoNames), loadRepos(db, { names: repoNames }), loadLatestMainHeads(db, repoNames),
    liveTasksMany(db, uniq), optionalChecksOf(db), reposWithNoCi(db, repoNames), loadTrips(db, { active: true }), loadStageLimits(db, MERGE_LIMIT_DEFAULTS), readConfig(db, ["pipeline_enabled", "pipeline_login", ...repoNames.flatMap((r) => [settingKey(REPO_SETTINGS.mergeDryRun.name, r), settingKey(REPO_SETTINGS.reviewTakeoverHours.name, r)])]),
    loadLinks(db, uniq), loadRepoDeps(db, { repos: repoNames }),
  ]));
  const depRepos = new Set(repoDeps.map((d) => d.repo));
  const basePins = new Map<string, DepPin[]>();
  for (const d of repoDeps) basePins.set(d.repo, [...(basePins.get(d.repo) ?? []), ...d.pins]);
  const depSlugs = await slugsOf(uniq.map((k) => k.repo));
  const present = uniq.filter((k) => rows.has(keyOf(k)) && tracked.has(k.repo));
  if (!present.length) return out;
  const rowOf = (k: ItemKey): ItemRow => rows.get(keyOf(k))!;
  const prKeys = present.filter((k) => rowOf(k).kind === "pr");
  const issueKeys = present.filter((k) => rowOf(k).kind === "issue");
  const implKeys = issueKeys.flatMap((k) => { const n = rowOf(k).prNumber; return n === null ? [] : [{ repo: k.repo, number: n }]; });
  const permPairs = present.flatMap((k) => { const as = runsAs(rowOf(k)); return as ? [{ login: as, repo: k.repo }] : []; });
  // The upstream pull requests of live and requested autorepins (design 7.1), as their tasks name them.
  const repinOf = new Map(present.map((k) => [keyOf(k), repinsOf([...(live.get(keyOf(k)) ?? []), ...rowOf(k).requests])]));
  // What the items wait on (found links, less what a person ignored) and the items that wait on them.
  const foundOf = (k: ItemKey): ItemLink[] => (links.from.get(keyOf(k)) ?? []).filter((l) => l.source !== "command" && !linkIgnored(rowOf(k).ignored, l));
  const dependentKeys = [...new Map(present.flatMap((k) => (links.to.get(keyOf(k)) ?? []).filter((l) => l.source !== "command").map((l) => [keyOf(l.item), l.item] as const))).values()];
  // The other repos the links name: an item of one that is not public is shown without its name.
  const afterOf = (k: ItemKey): ItemKey[] => (rowOf(k).after ?? []).filter((on) => !rowOf(k).ignored.some((x) => x.item && keyOf(x.item) === keyOf(on)));
  const linkRepos = [...new Set(present.flatMap((k) => [...(links.from.get(keyOf(k)) ?? []).map((l) => l.on.repo), ...(links.to.get(keyOf(k)) ?? []).map((l) => l.item.repo), ...afterOf(k).map((on) => on.repo)]))];
  const upKeys = [...new Map([
    ...[...repinOf.values()].flat().map((r) => [keyOf(r.upstream), r.upstream] as const),
    ...present.flatMap((k) => foundOf(k).map((l) => [keyOf(l.on), l.on] as const)),
    ...present.flatMap((k) => afterOf(k).map((on) => [keyOf(on), on] as const)),
  ]).values()];
  // What holds an item's work: its text's `Depends on` links and a person's `after` (WaitLink.hold).
  const holdsWork = (k: ItemKey): boolean => afterOf(k).length > 0 || foundOf(k).some((l) => l.hold);
  // A cycle of waits is followed only for a PR with goal merge that waits on a link, or a started item whose work a dependency
  // holds; the wait graph is read once for all of them.
  const cycleCandidates = present.some((k) => (rowOf(k).kind === "pr" && rowOf(k).goal === "merge" && foundOf(k).length > 0) || (rowOf(k).goal !== null && holdsWork(k)));
  const mergeLimit = limits.get("merge")?.perDay ?? null;
  const limitSince = maxIso(dayStartOf(now), limits.get("merge")?.resetAt) ?? dayStartOf(now);

  // Wave 2: the mirror, the item's own records, merge state and resources. The runner routing reads no started work: it
  // routes by the row's approver and starter.
  const suggestedPrKeys = prKeys.filter((k) => rowOf(k).parts.some((p) => p.suggested && p.state !== "dropped"));
  const [prs, prTexts, issues, impls, upstreams, checks, commits, files, made, approvals, batches, perms, ahead, envs, merged, own, reads, quiet, dependents, prDeps, waitGraph, linkRepoRows, gates, settled] = await db.together(() => Promise.all([
    loadPrMirror(db, prKeys), suggestedPrKeys.length ? loadItems(db, suggestedPrKeys, "text") : Promise.resolve(new Map<string, ItemOf<"text">>()), loadItems(db, issueKeys, "card"), loadItems(db, implKeys, "ref"), loadItems(db, upKeys, "card"), loadChecks(db, prKeys), loadCommits(db, prKeys), loadFiles(db, prKeys),
    loadMadePushes(db, prKeys), loadRunApprovals(db, prKeys), loadBatchMembership(db, prKeys),
    loadPermissions(db, permPairs),
    aheadFor(db, nowMs),
    loadEnvs(db, { enabled: true, nowMs }),
    mergeLimit === null ? Promise.resolve(null) : countMerges(db, { since: limitSince }),
    Promise.all(present.map(async (k) => {
      const [question, tasks, effects] = await Promise.all([openQuestion(db, k), tasksOf(db, k, { limit: 500 }), effectsOf(db, k)]);
      return { k, question, tasks, effects };
    })),
    loadItemReads(db, prKeys),
    prKeys.length ? loadQuiet(db, prKeys.map(keyOf)) : Promise.resolve(new Set<string>()),
    dependentKeys.length ? loadItemRows(db, dependentKeys) : Promise.resolve(new Map<string, ItemRow>()),
    loadPrDeps(db, prKeys),
    cycleCandidates ? loadWaitGraph(db) : Promise.resolve([] as WaitEdge[]),
    linkRepos.length ? loadRepos(db, { names: linkRepos, all: true }) : Promise.resolve(new Map<string, { visibility: string | null }>()),
    loadGates(db, prKeys),
    // An issue classified as a bug is investigated (IssueFacts.investigates): the current run's settled labels, as the auto rule reads them.
    issueKeys.length ? classifyRun(db).then((run) => loadSettled(db, issueKeys, run)) : Promise.resolve(new Map<string, Settled>()),
  ]));
  // The repos of the head pins not known to be on their default branch are named too (LinkFacts.offDefault); their rows can
  // only be read once the pins are.
  const pinRepos = [...new Set([...prDeps.values()].flatMap((d) => d.pins.flatMap((p) => (p.onDefault && p.onDefault.on !== true && !linkRepoRows.has(p.onDefault.upstream) ? [p.onDefault.upstream] : []))))];
  const namedRepoRows = pinRepos.length ? new Map([...linkRepoRows, ...(await loadRepos(db, { names: pinRepos, all: true }))]) : linkRepoRows;

  // Wave 3: comments by each item's author (one read per author), the batches and the car below, a red-main PR's targets, tries.
  const authorOf = new Map<string, string>();
  for (const k of prKeys) { const a = prAuthor(rowOf(k), prs.get(keyOf(k))?.item.author); if (a) authorOf.set(keyOf(k), a); }
  for (const k of issueKeys) { const a = issues.get(keyOf(k))?.author; if (a) authorOf.set(keyOf(k), a); }
  const byAuthor = new Map<string, ItemKey[]>();
  for (const k of present) { const a = authorOf.get(keyOf(k)); if (a) (byAuthor.get(a) ?? byAuthor.set(a, []).get(a)!).push(k); }
  // Only repos with a PR on a red-main branch name read their red-main state; the branch name alone proves nothing.
  const onRedBranch = prKeys.filter((k) => redMainHead(prs.get(keyOf(k))?.item.head_ref ?? ""));
  const redRepos = [...new Set(onRedBranch.map((k) => k.repo))];
  const repoReads = loadCache(db);
  const redStates = new Map(await db.together(() => Promise.all(redRepos.map(async (r) => [r, (await repoReads.red(r)).pr] as const))));
  const intents = new Set(await db.together(() => Promise.all(onRedBranch.map(async (k) => (redIntentOf(rowOf(k)) || (await eventApplied(db, k, redMainIntentKey(k))) ? [keyOf(k)] : []))).then((xs) => xs.flat())));
  const redHeads = redMainPrs(prKeys.flatMap((k) => { const it = prs.get(keyOf(k))?.item; return it ? [{ item: k, headRef: it.head_ref, headRepo: it.head_repo, intent: intents.has(keyOf(k)) }] : []; }),
    redStates, cfg.pipelineLogin);
  const headOfItem = (k: ItemKey): string | null => (rowOf(k).kind === "pr" ? prs.get(keyOf(k))?.item.head_oid ?? null : null);
  // The surge breaker pauses automatic work on outside authors' items only: who is outside is read only while it is tripped.
  const surgeOn = trips.has(OUTSIDE_SURGE_KEY);
  // Failed tries of AutoCraft's own fault count only under the code they failed on: new code's release of own faults ends them.
  // The layers' stored health checks: a pass after a task's last infra failure ends its infra wait (next.ts queuedHold).
  const coreHealth = await loadCoreHealth(db);
  const releasedAt = coreHealth.releasedAt ?? null;
  const layerChecks = coreHealth.layers;
  // A red-main PR's targets follow the default branch: while it is red, the failures stored for its settled red head; else
  // (or while that head's are unread) those of the head the branch was cut from.
  const mainNows = new Map(await db.together(() => Promise.all(redRepos.map(async (r) => [r, await mainNow(db, r, nowMs)] as const))));
  const targetHeads = new Map<string, string[]>([...redHeads].map(([key, cut]) => {
    const now = mainNows.get(key.slice(0, key.lastIndexOf("#")));
    return [key, now?.red && now.at && now.at !== cut ? [now.at, cut] : [cut]];
  }));
  const prHeads = prKeys.flatMap((k) => { const head = headOfItem(k); return head ? [{ ...k, head }] : []; });
  const [commentStats, batchRows, mainFails, tries, outside, pool, landings, identity, ejections, released, selfLogins] = await db.together(() => Promise.all([
    Promise.all([...byAuthor].map(([author, ks]) => loadCommentStats(db, ks, { authors: [author] }))).then((ms) => new Map(ms.flatMap((m) => [...m]))),
    loadBatches(db, [...new Set([...batches.values()].map((b) => b.batchId))]),
    Promise.all([...targetHeads].map(async ([key, shas]) => {
      for (const sha of shas) {
        const f = await loadMainFailures(db, key.slice(0, key.lastIndexOf("#")), sha);
        if (f?.state === "read") return [key, f] as const;
      }
      return [key, null] as const;
    })).then((xs) => new Map(xs)),
    Promise.all(present.map(async (k) => [keyOf(k), await triesAt(db, k, headOfItem(k), rowOf(k).triesSince, releasedAt)] as const)).then((xs) => new Map(xs)),
    surgeOn ? outsideItems(db, present.filter((k) => automatic(rowOf(k)))) : Promise.resolve(new Set<string>()),
    workspacePool(db, envs, nowMs),
    loadLanding(db, prHeads),
    prKeys.length ? githubIdentity(db) : Promise.resolve(null),
    loadEjectionsAt(db, prHeads),
    loadReleasedHeads(db, prKeys),
    prKeys.length ? loadOwnLogins(db) : Promise.resolve(new Set<string>()),
  ]));
  const ours = new Set([...selfLogins].map(plainLogin));
  // The car the train ejected this PR from at its head as a culprit, unless set aside (`batch-again`).
  const aloneOf = new Map<string, { car: number; reason: string | null }>();
  for (const k of prKeys) {
    const head = headOfItem(k);
    if (!head) continue;
    const ref = headOf(k.repo, k.number, head), e = ejections.get(ref);
    if (e && !released.has(ref)) aloneOf.set(keyOf(k), { car: e.car, reason: e.reason });
  }
  const aloneBatches = aloneOf.size ? await loadBatches(db, [...new Set([...aloneOf.values()].map((a) => a.car))]) : new Map<number, never>();
  // The ejected head joins no car again: it stays out until a new head, a set-aside or a carry. Once a ci-fix of this car ended at
  // the head without clearing it and the default branch moved past the car's base, the failure may be gone on the new default
  // branch, or still there: the next ci-fix merges the head with that branch's head (MergeFacts.ejected.onMain), where a failure
  // that is gone sets the ejection aside and one that stays is fixed.
  const tasksOfKey = new Map(own.map((o) => [keyOf(o.k), o.tasks] as const));
  const onMainOf = (key: string, a: { car: number }): string | null => {
    const b = aloneBatches.get(a.car), main = latestMain.get(key.slice(0, key.lastIndexOf("#")))?.head_sha ?? null;
    const head = headOfItem(present.find((x) => keyOf(x) === key)!);
    const fixEnded = (tasksOfKey.get(key) ?? []).some((t) => t.kind === "ci-fix" && t.trigger.failedBatch?.id === a.car && t.state === "done" && t.headAtStart === head);
    return b && main && main !== (b.root_sha ?? b.base_sha) && fixEnded ? main : null;
  };
  const ejectedOf = new Map(await db.together(() => Promise.all([...aloneOf].map(async ([key, a]) => {
    const k = present.find((x) => keyOf(x) === key)!;
    const failing = failingOf(await eventLines(db, k, { limit: EJECTED_LINES }), a.car);
    return [key, { car: a.car, commit: aloneBatches.get(a.car)?.commit_sha ?? null, reason: a.reason, failing, onMain: onMainOf(key, a) }] as const;
  }))));
  // A writer's changes-requested review (src/merge/changes-requested.ts), from the newest stored reading of the PR's writer
  // reviews; where one requests changes, each person's instructions on the item are read too.
  const reviewsOf = (k: ItemKey): WriterReview[] => {
    try { return JSON.parse(gates.get(keyOf(k))?.reviews ?? "[]") as WriterReview[]; } catch { return []; }
  };
  const crKeys = prKeys.filter((k) => reviewsOf(k).some((r) => r.state === "CHANGES_REQUESTED"));
  const instructions = crKeys.length ? await latestInstructions(db, crKeys, instructs) : new Map<string, never>();
  // The review takeover (src/task/takeover.ts) of the standing reviews: due review_takeover_hours after the latest of them and the
  // author's last activity, for an item in the workflow (a person started or approved it, or the automatic rule took it up in a repo
  // whose switch is on).
  const changesRequestedOf = (k: ItemKey, row: ItemRow, authorActiveAt: string | null, tasks: readonly Task[]): MergeFacts["changesRequested"] => {
    const instructed = instructionsOf(instructions.get(keyOf(k)), row);
    const by = heldBy(reviewsOf(k), instructed);
    if (!by.length) return null;
    const reviews = standingReviews(reviewsOf(k), instructed);
    const clock = takeoverClock(reviews, authorActiveAt);
    const inWorkflow = startedByPerson(row) || (automatic(row) && (tracked.get(k.repo)?.on ?? false));
    const hours = cfg.repo(k.repo).reviewTakeoverHours;
    // A stored reading without a holding review's id or submission time (one stored before they were kept) gets a live read after
    // the step, which reduces the item again: otherwise nothing reads a PR nobody touches, and its takeover never comes due.
    if (inWorkflow && hours > 0 && reviews.length < by.length && deps.readLater && reviewIdsDue(keyOf(k))) {
      deps.readLater(`review-ids:${keyOf(k)}`, () => { reviewIdsRead(keyOf(k)); return deps.reviewIds(db, k.repo, k.number); });
    }
    const takeoverAt = inWorkflow && reviews.length === by.length ? takeoverAtOf(clock, hours) : null;
    return { by, reviews, clock, takeoverAt, takeover: takeoverRan(tasks, reviews, clock) };
  };
  const reviewsUnreadOf = (k: ItemKey): MergeFacts["reviewsUnread"] => {
    const g = gates.get(keyOf(k));
    return g && Number(g.failures) >= REVIEW_READ_FAILURES && g.failed_at ? { failures: Number(g.failures), at: g.failed_at } : null;
  };
  const batchPrs = [...batchRows.values()].flatMap((b) => (b.pr_number == null ? [] : [{ repo: b.repo, number: b.pr_number }]));
  const batchChecks = batchPrs.length ? await loadChecks(db, batchPrs) : new Map<string, never>();

  // A repo with no CI: AutoCraft's build and test is the check of a merge-goal PR head that has no GitHub check (design Q5).
  const noCiKeys = prKeys.filter((k) => noCi.has(k.repo) && rowOf(k).goal === "merge");
  const builds = noCiKeys.length ? await loadStepTasks(db, BUILD_CHECK_STEP, noCiKeys) : new Map<string, TaskRecord[]>();
  const ciTimes = new Map<string, Promise<number[]>>();
  const timesOf = (repo: string): Promise<number[]> => ciTimes.get(repo) ?? ciTimes.set(repo, ciTimesMsOf(db, repo)).get(repo)!;
  const medianOf = async (repo: string): Promise<number | null> => medianMs(await timesOf(repo));
  const p95Of = async (repo: string): Promise<number | null> => p95Ms(await timesOf(repo));
  // The checks the default branch requires: the merge train's reading of its rules, else what its recent cars stored, else the gate checks.
  const required = new Map<string, Promise<(name: string) => boolean>>();
  const requiredOf = (repo: string): Promise<(name: string) => boolean> => required.get(repo) ?? required.set(repo, (async () => {
    const rules = recalledRequired(repo)?.names;
    if (rules) return (n: string) => rules.has(n);
    const cars = await loadRequiredCheckNames(db, repo);
    return cars.size ? (n: string) => cars.has(n) : (n: string) => GATE_CHECK.test(n);
  })()).get(repo)!;

  const mergeLimitHit = mergeLimit !== null && merged !== null && merged >= mergeLimit ? { until: nextDayOf(now) } : null;
  const tripSet = new Set(trips.keys());
  const health = new Map<HealthLayer, Promise<boolean>>();
  const healthy = (l: HealthLayer): Promise<boolean> => health.get(l) ?? health.set(l, deps.layerHealthy(l, db)).get(l)!;
  const deferred = deps.readLater !== undefined && db.inTransaction();
  const manifests = new Map<string, Promise<string>>();
  const manifestOf = (repo: string): Promise<string> => manifests.get(repo) ?? manifests.set(repo, repoToolchain(db, repo).then((c) => buildManifestOf(c.toolchain))).get(repo)!;
  const knownBuildAt = async (repo: string, head: string): Promise<boolean | "unread"> => {
    const manifest = await manifestOf(repo);
    const hit = knownBuildCache.get(`${repo}@${head}:${manifest}`);
    if (hit !== undefined) return hit;
    if (deferred) { deps.readLater!(`known-build:${repo}@${head}:${manifest}`, () => readKnownBuildInto(deps.knownBuild, repo, head, manifest)); return "unread"; }
    return (await readKnownBuildInto(deps.knownBuild, repo, head, manifest)) ?? "unread";
  };

  /**
   * An item's relations (LinkFacts). What waits on it: the open dependants with goal merge, not parked, whose link to it they
   * did not ignore. A cycle is followed in the wait graph for a PR with goal merge, and the first PR of the chain by repo and
   * number asks; the others wait on their links.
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
      neededBy.set(keyOf(l.item), l.item);
      for (const login of [r.started?.login, r.approved?.login]) if (login && login !== AUTO_RULE) people.set(login.toLowerCase(), login);
    }
    // Once per item and upstream: a repin that left the pin as it was is not tried again; the PR goes on with the pin it has.
    const repinRan = (on: ItemKey): boolean => tasks.some((x) => x.kind === "do" && x.trigger.preset === "autorepin" && x.requestedBy === null && x.trigger.upstream && keyOf(x.trigger.upstream) === keyOf(on) && x.state === "done");
    const waitsOn = foundOf(k).map((l): WaitLink => {
      const ran = repinRan(l.on);
      return {
        item: l.on, source: l.source === "manifest" ? "manifest" : "body", state: linkState(upstreams.get(keyOf(l.on))), pin: l.pin, head: l.source === "manifest" ? l.head : null,
        atHead: l.source !== "manifest" || l.head === itemHead, repinRan: ran, ...(l.hold ? { hold: true as const } : {}),
      };
    });
    for (const on of afterOf(k)) {
      if (waitsOn.some((l) => l.hold && keyOf(l.item) === keyOf(on))) continue;
      waitsOn.push({ item: on, source: "after", state: linkState(upstreams.get(keyOf(on))), pin: null, head: null, atHead: true, repinRan: false, hold: true });
    }
    // The same rule as the reader's (src/deps/links.ts): a goal-merge PR that changes a manifest is read in any repo.
    const changes = !depRepos.has(k.repo) && row.goal === "merge" && touchesManifests((files.get(key) ?? []).map((f) => f.path));
    const reads = itemHead !== null && row.kind === "pr" && readsDeps(k.repo, depRepos.has(k.repo), depSlugs, changes);
    const stored = prDeps.get(key);
    const readState = reads ? depsReadState(stored, itemHead!, nowMs) : "read";
    const offDefault = (itemHead !== null && stored?.head === itemHead ? offDefaultPins(stored.pins, itemHead, row.ignored, links.from.get(key) ?? [], basePins.get(k.repo) ?? []) : [])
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

  for (const { k, question, tasks, effects } of own) {
    const key = keyOf(k), row = rowOf(k);
    const t = tries.get(key) ?? {};
    // The layers this item's tries last failed on, while their health check still fails.
    const infra: Partial<Record<HealthLayer, string>> = {};
    for (const x of Object.values(t)) {
      if (!x) continue;
      const l: HealthLayer | undefined = x.lastFault ? "harness" : x.lastLayer;
      if (!l || !HEALTH_LAYERS.includes(l) || infra[l] !== undefined) continue;
      if (!(await healthy(l))) infra[l] = x.lastEndedAt ?? now;
    }
    const liveTasks = liveOf(live.get(key) ?? []);
    // The runners' room once the queued tasks ahead are bound, less this item's own (core-route.ts viewFor).
    const snapshot = viewFor(ahead, key, row);
    const ownRunners: Record<string, RunnerFacts> = {};
    // Who asked for the item's work of each kind: their work goes past background calls on the shared runners too.
    const askers: Partial<Record<TaskKind, string>> = {};
    for (const s of [liveTasks.pushing?.task, ...liveTasks.readOnly.map((x) => x.task), ...row.requests])
      if (s?.requestedBy && s.requestedBy.login !== AUTO_RULE) {
        ownRunners[s.requestedBy.login] ??= ownRunner(snapshot, s.requestedBy.login, k.repo, s.kind, s.scope, { quiet: quiet.has(key), row });
        askers[s.kind] ??= s.requestedBy.login;
      }
    const isRedMain = redHeads.has(key);
    const runner: Partial<Record<TaskKind, RunnerFacts>> = {};
    // A `do` next() starts is the automatic autorepin of a found link or a review takeover, both routed as fix-ups (a person's own
    // `do` reads ownRunners).
    for (const kind of MODEL_KINDS) runner[kind] = runnerRoute(snapshot, { row, repo: k.repo, kind, redMain: isRedMain, asker: askers[kind] ?? null, ...(kind === "do" && AUTOREPIN_TRIGGER.routeAs ? { routeAs: AUTOREPIN_TRIGGER.routeAs } : {}) });
    const paused = pausesOf({ row, repo: k.repo, repoOn: tracked.get(k.repo)?.on ?? false, pipelineOn: cfg.pipelineEnabled, outside: outside.has(key), trips: tripSet, mergeLimit: mergeLimitHit, endsBreaker: isRedMain });
    const defaultBranch = repoRows.get(k.repo)?.default_branch ?? "";
    const commented = commentStats.get(key)?.newest ?? null;
    const repins: Record<string, RepinFacts> = {};
    for (const r of repinOf.get(key) ?? []) repins[itemId(r.upstream)] ??= { item: r.upstream, ...repinWaits(deps, r, upstreams.get(keyOf(r.upstream))?.state, row.wait) };
    const itemHead = headOfItem(k);
    const linkFacts = linkFactsOf(k, row, tasks, itemHead);
    const pods = podsOf(envs, { active: pool.active, holds: pool.holders.has(key), readyAt: pool.readyAt.get(k.repo) });
    const asker = question?.taskId != null ? tasks.find((x) => x.id === question.taskId) ?? null : null;
    const base = { item: k, row, now, question, asker, live: liveTasks, tries: t, runner, ownRunners, pods, paused, infra, ...(releasedAt !== null && { released: releasedAt }), layerChecks, repins, links: linkFacts, paced: pacedOf(effects) };

    if (row.kind === "issue") {
      const it = issues.get(key);
      if (!it) continue;
      const impl = row.prNumber === null ? undefined : impls.get(keyOf({ repo: k.repo, number: row.prNumber }));
      const facts: IssueFacts = {
        ...base, kind: "issue",
        github: { state: it.state === "OPEN" ? "open" : "closed", author: it.author ?? "", authorActiveAt: commented, defaultBranch, defaultHead: latestMain.get(k.repo)?.head_sha ?? null },
        reviewDone: issueReviewDone(row, tasks),
        reviewEnded: issueReviewEnded(row, tasks),
        review: issueReview(tasks),
        investigates: issueInvestigates({ labels: labelNames(it.labels), settled: settled.get(key)?.label ?? null, row, tasks }),
        plan: issuePlan(tasks),
        implementationPr: row.prNumber === null || !impl ? null : { number: row.prNumber, state: prState(impl.state) },
        closeRefused: closeRefused(effects, k, row.prNumber),
      };
      out.set(key, facts);
      continue;
    }

    const pr = prs.get(key);
    if (!pr?.item.head_oid) continue;
    const it = pr.item, head = pr.item.head_oid, author = prAuthor(row, it.author) ?? "";
    const edges = ownEdges(made.get(key) ?? [], tasks);
    const stored = checks.get(key);
    const atHead = stored?.head_oid === head ? stored : undefined;
    const approval = approvals.get(headOf(k.repo, k.number, head));
    const { reruns, rerunAfter, rerunInFlight, refused: refusedRun } = ciEffects(effects, head, atHead?.fetched_at ?? null);
    const madeHere = made.get(key) ?? [];
    // A head without the build AutoCraft runs has no check at all in a repo with no CI; while that is unread, the build waits.
    const known = noCi.has(k.repo) && row.goal === "merge" && !parseStoredChecks(atHead?.checks).length ? await knownBuildAt(k.repo, head) : false;
    const build = known === "unread" ? UNREAD_BUILD
      : known ? await buildCheckOf(db, { head, builds: builds.get(key) ?? [], effects, made: madeHere, tasks }) : undefined;
    const raw = build ? null : ciSummary({
      head, optional: optionalOf(k.repo), noCi: noCi.has(k.repo), approvedRunsPending: !!approval?.approved.length,
      stored: stored ? { head: stored.head_oid, overall: stored.overall, checks: parseStoredChecks(stored.checks) } : null,
    });
    const own = raw && atHead ? await ownCiAt(db, k, head, raw, parseStoredChecks(atHead.checks), { effects, triesSince: row.triesSince, healthy }) : {};
    const sum = raw ? withRerun(raw, rerunInFlight || own.running === true) : buildSummary(head, build!);
    const fails = mainFails.get(key);
    const redMain = isRedMain ? (fails ? failuresOf(fails.keys) : []) : null;
    const redMainChange = isRedMain ? redMainChangeOf(it, mainNows.get(k.repo) ?? null, fails ?? null, optionalOf(k.repo)) : undefined;
    const fork = forkRuns(approval, head);
    const readAt = reads.get(key) ?? null;
    const accepted = acceptedBy(edges, row.acceptedHead, head, readAt);
    // Check 14 reads it only for fork runs awaiting approval at an accepted head; elsewhere it is not read from git.
    const touchesWorkflows = !accepted || !fork.awaiting ? !accepted && (files.get(key) ?? []).some((f) => f.path.startsWith(".github/"))
      : await workflowsSinceSeen(deps.ownDiffs, { row, head, baseRef: it.base_ref ?? defaultBranch, edges, tasks }, deferred ? (read) => deps.readLater!(`workflows:${keyOf(k)}@${head}`, read) : undefined);
    const seenAt = headSeenAt(head, commits.get(key) ?? [], madeHere, row);
    // Runs a person must approve (a refused approval, workflow changes) are a question, never settled by time. A rerun in flight
    // is not held: its effect ends it, and the facts read from a red head (noNewFailures) are read only once it ended.
    const personApproves = !!(refusedRun ?? fork.denied) || (fork.awaiting && touchesWorkflows);
    const forkRunsSig = fork.awaiting && approval ? runsSig(approval.runs) : undefined;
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
    const boundMs = since ? ciSettleBoundMs(await p95Of(k.repo)) : 0;
    // Such a check still pending past the settle bound is stuck and no longer counts as running: a required one means CI did
    // not report at the head, one in a workflow run where a job failed holds that run, and any other (a third-party app's
    // status) is left out.
    let stuck: CiFacts["stuck"];
    if (since && started.length && nowMs >= Date.parse(since) + boundMs) {
      const failedRuns = new Set(storedAt.flatMap((c) => (c.state === "failure" && c.run !== undefined ? [c.run] : [])));
      const names = [...new Set(started.map((c) => c.name))];
      const inFailedRun = [...new Set(started.filter((c) => c.run !== undefined && failedRuns.has(c.run)).map((c) => c.name))];
      const isRequired = await requiredOf(k.repo);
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
      noNewFailures: ciSum.state !== "red" ? true : build ? false : ciSum.running > 0 || stuck?.inFailedRun ? "unknown" : await noNew(db, k.repo, head, ciSum.failing, ciSum.failingChecks, redMain, deps.readHead, deferred ? {
        given: deps.headRead,
        missed: () => deps.readLater!(`logs:${headReadKey(k.repo, head)}`, () => noNew(db, k.repo, head, ciSum.failing, ciSum.failingChecks, redMain, deps.readHead)),
      } : {}),
      ...(build ? {} : await triageAt(db, k.repo, ciSum, (files.get(key) ?? []).map((f) => f.path))),
      forkRunsAwaiting: fork.awaiting,
      ...(forkRunsSig !== undefined ? { forkRunsSig } : {}),
      ...(approvalSent ? { forkRunsApprovalSent: true as const } : {}),
      forkApprovalRefused: refusedRun ?? fork.denied,
      touchesWorkflows,
      seenAt,
      medianMs: noCheckReported(ciSum) ? await medianOf(k.repo) : null,
      restart: restartAt(effects, head),
      ...(build ? { build } : {}),
    };
    // A red head with new failures may have taken them in with the default branch, or the default branch may fail them now:
    // only where the merge rule can use it.
    if (row.goal === "merge" && !redMain && !build && ci.state === "red" && ci.noNewFailures === false) {
      Object.assign(ci, await fromDefault(db, repoReads, k, head, sum.failing, latestMain.get(k.repo)?.head_sha ?? null, nowMs, deps,
        deferred ? (read) => deps.readLater!(`tested:${keyOf(k)}@${head}`, read) : undefined));
    }
    const membership = batches.get(key);
    const as = runsAs(row);
    const perm = as === null ? undefined : perms.get(permKey(as, k.repo));
    const inFlight = row.mergeStarted && row.mergeStarted.head === head && (await mergeCallLive(db, row.mergeStarted)) ? { head, since: row.mergeStarted.at } : null;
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
        id: membership.batchId, ref: membership.branch, ...(batchRow?.pr_number != null && batchRow.pr_url ? { pr: { number: Number(batchRow.pr_number), url: batchRow.pr_url } } : {}), ...(Number(batchRow?.ci_reruns ?? 0) > 0 ? { rerun: true } : {}),
        ...batchCi(batchRow?.pr_number != null ? batchChecks.get(keyOf({ repo: batchRow.repo, number: batchRow.pr_number })) : undefined, batchRow?.commit_sha, optionalOf(k.repo)),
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
    const afterUpdate = afterUpdateOf(row, tasks, edges, head, readAt, question?.state === "open" ? question.taskId ?? null : null);
    const textRow = prTexts.get(key);
    const facts: PrFacts = {
      ...base, kind: "pr",
      github: {
        state: prState(it.state), draft: !!(atHead ? atHead.is_draft : it.is_draft), head, base: it.base_ref ?? "", defaultBranch, defaultHead: latestMain.get(k.repo)?.head_sha ?? null, author,
        authorActiveAt: maxIso(pushedAt, commented), fork: isFork({ repo: k.repo, head_repo: it.head_repo }),
        maintainerCanModify: !!(atHead ? atHead.maintainer_can_modify : it.maintainer_can_modify), ownHead: ownHeadRepo(k.repo, it.head_repo, cfg.pipelineLogin),
        // The mirror's author, who opened the PR on GitHub (`author` names the carried PR's author).
        ...(it.author && ours.has(plainLogin(it.author)) ? { ownPr: true } : {}),
      },
      ...(textRow ? { prText: { title: textRow.title ?? "", body: textRow.body } } : {}),
      app: identity === "app",
      ...(afterUpdate ? { afterUpdate } : {}),
      landing: landingOf(landings.get(key), {
        fork: isFork({ repo: k.repo, head_repo: it.head_repo }), editsOff: !(atHead ? atHead.maintainer_can_modify : it.maintainer_can_modify), app: identity === "app", triesSince: row.triesSince,
      }),
      redMain,
      ...(redMainChange ? { redMainChange } : {}),
      ...(ruleApprovedMerge(row) ? { sensitive: sensitiveOf(k, head, row.triesSince) } : {}),
      ci,
      review: reviewFacts(row, head, tasks, edges, readAt),
      merge,
    };
    out.set(key, facts);
  }
  return out;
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
    loadChecks(db, [item]), loadRunApprovals(db, [item]), optionalChecksOf(db), reposWithNoCi(db, [item.repo]), effectsOf(db, item),
  ]));
  const stored = checks.get(keyOf(item));
  const approval = approvals.get(headOf(item.repo, item.number, head));
  const { reruns, rerunInFlight, refused } = ciEffects(effects, head, stored?.head_oid === head ? stored.fetched_at : null);
  const raw = ciSummary({
    head, optional: optionalOf(item.repo), noCi: noCi.has(item.repo), approvedRunsPending: !!approval?.approved.length,
    stored: stored ? { head: stored.head_oid, overall: stored.overall, checks: parseStoredChecks(stored.checks) } : null,
  });
  const own = stored?.head_oid === head ? await ownCiAt(db, item, head, raw, parseStoredChecks(stored.checks), { effects, triesSince: null, healthy: (l) => (depsIn?.layerHealthy ?? realLayerHealthy)(l, db) }) : {};
  const sum = withRerun(raw, rerunInFlight || own.running === true);
  const fork = forkRuns(approval, head);
  return {
    ...sum, rerunsAtHead: reruns,
    ...(own.unrun ? { ownCiUnrun: own.unrun } : {}),
    noNewFailures: sum.state !== "red" ? true : sum.running > 0 ? "unknown" : await noNew(db, item.repo, head, sum.failing, sum.failingChecks, redMain, read),
    forkRunsAwaiting: fork.awaiting, forkApprovalRefused: refused ?? fork.denied, touchesWorkflows: false,
  };
}
