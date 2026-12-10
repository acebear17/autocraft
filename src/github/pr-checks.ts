// CI and merge state of PR heads: one GraphQL query per chunk of PRs, stored in pr_checks.
import { CHECKS_PER_QUERY, MERGE_CHECK_NAME } from "../item/contract.ts";
import { emitChecks } from "../mirror-events.ts";
import { ownerOf } from "../owners.ts";
import { optionalChecks } from "../optional-checks.ts";
import type { Querier } from "../mirror.ts";
import { overallsFrom, type Suite } from "../merge/ci-approval.ts";
import type { Db } from "../db/index.ts";
import { loadPrHeadFailures, loadRunApprovals, recordRuns } from "../data/merge/index.ts";
import { learnFlakes, passedChecks, passedSince, testsOf } from "../merge/flakes.ts";
import { githubIdentity } from "../github/identity.ts";
import { listItems, loadChecks, saveChecks as saveCheckRows, SAVE_CHECKS_ROWS } from "../data/mirror/index.ts";

export { CHECKS_PER_QUERY };
/** Check contexts read per PR head: a reading with this many may lack some. */
const CONTEXTS_READ = 100;

export type CheckState = "success" | "failure" | "pending" | "skipped";
export type Overall = "success" | "failure" | "pending" | "none";

/**
 * One stored check. A failed check run also keeps GitHub's conclusion (lowercase: failure, timed_out, cancelled,
 * startup_failure, stale, action_required) and its workflow run's id, so a reader can tell a time-out or cancel from a
 * failure and rerun that run. A pending one keeps whether it started (`running`: a check run in progress, or a status whose
 * service reported it pending), waits for a deployment environment's approval (`waiting`) or is queued (`queued`), and a
 * pending check run its workflow run's id. A pending check stored before `status` was read has none.
 */
export type StoredCheck = { name: string; state: CheckState; conclusion?: string; run?: number; status?: "queued" | "running" | "waiting" };

export type PrChecks = {
  repo: string; number: number; head_oid: string; state: string; is_draft: boolean;
  overall: Overall; checks: StoredCheck[];
  mergeable: string | null; maintainer_can_modify: boolean;
  /** GitHub's merge state status (CLEAN, BEHIND, BLOCKED, ...), null when not reported. */
  merge_state?: string | null;
  /** The PR comes from a fork, and the workflow runs' check suites at its head. */
  cross_repo?: boolean; suites?: Suite[];
};

/** The selection of each PR `numbers`, aliased `pr<number>`, inside a repository: parseChecks reads what it returns. */
export function prChecksFields(numbers: number[]): string {
  return numbers.map((n) => `
    pr${n}: pullRequest(number: ${n}) {
      number state isDraft headRefOid mergeable mergeStateStatus maintainerCanModify isCrossRepository
      commits(last: 1) { nodes { commit { oid
        checkSuites(last: 20, filterBy: { appId: 15368 }) { nodes { status conclusion workflowRun { databaseId event workflow { name } } } }
        statusCheckRollup { contexts(first: ${CONTEXTS_READ}) { nodes {
        __typename
        ... on CheckRun { name status conclusion checkSuite { workflowRun { databaseId } } }
        ... on StatusContext { context state }
      } } } } } }
    }`).join("");
}

export function checksQuery(numbers: number[]): string {
  return `query($owner: String!, $name: String!) {
  rateLimit { cost remaining resetAt }
  repository(owner: $owner, name: $name) {${prChecksFields(numbers)}
  }
}`;
}

export type Ctx = { __typename?: string; name?: string; status?: string; conclusion?: string | null; context?: string; state?: string; checkSuite?: { workflowRun?: { databaseId?: number | null } | null } | null };

/** AutoCraft's own "AutoCraft merge" check run (src/merge/check.ts): it says where the item is in the merge queue, never what CI found. */
export const ownMergeCheck = (c: Ctx): boolean => c.__typename === "CheckRun" && c.name === MERGE_CHECK_NAME && !c.checkSuite?.workflowRun;

/** A context as stored: a failed check run keeps its conclusion and workflow run id, a pending one whether it started and its run id. */
export function storedCheck(c: Ctx): StoredCheck {
  const state = contextState(c);
  const out: StoredCheck = { name: c.name ?? c.context ?? "?", state };
  if (c.__typename === "StatusContext") return state === "pending" ? { ...out, status: "running" } : out;
  if (state === "pending") out.status = c.status === "IN_PROGRESS" ? "running" : c.status === "WAITING" ? "waiting" : "queued";
  else if (state !== "failure") return out;
  else if (c.conclusion) out.conclusion = c.conclusion.toLowerCase();
  const run = c.checkSuite?.workflowRun?.databaseId;
  if (typeof run === "number") out.run = run;
  return out;
}

/**
 * Whether a new reading of a head's checks shows CI starting again since the stored one: a check turned pending or started to
 * run (a pending check stored without `status` counts as not started), or the set of checks changed. A check that ended does not.
 * The set is compared only while both readings hold every context: past CONTEXTS_READ a reading shows only some of them.
 */
export function ciStartedIn(before: readonly StoredCheck[], after: readonly StoredCheck[]): boolean {
  const tally = (cs: readonly StoredCheck[], f: (c: StoredCheck) => boolean): Map<string, number> => {
    const m = new Map<string, number>();
    for (const c of cs) if (f(c)) m.set(c.name, (m.get(c.name) ?? 0) + 1);
    return m;
  };
  const grew = (f: (c: StoredCheck) => boolean): boolean => { const b = tally(before, f); return [...tally(after, f)].some(([n, k]) => k > (b.get(n) ?? 0)); };
  const names = (cs: readonly StoredCheck[]): string => cs.map((c) => c.name).sort().join("\n");
  const whole = before.length < CONTEXTS_READ && after.length < CONTEXTS_READ;
  return (whole && names(before) !== names(after)) || grew((c) => c.state === "pending") || grew((c) => c.state === "pending" && c.status === "running");
}

export function contextState(c: Ctx): CheckState {
  if (c.__typename === "StatusContext") {
    const s = c.state ?? "";
    return s === "SUCCESS" ? "success" : s === "FAILURE" || s === "ERROR" ? "failure" : "pending";
  }
  if (c.status !== "COMPLETED") return "pending";
  switch (c.conclusion) {
    case "SUCCESS": return "success";
    case "NEUTRAL": case "SKIPPED": return "skipped";
    default: return "failure"; // FAILURE, TIMED_OUT, CANCELLED, ACTION_REQUIRED, STARTUP_FAILURE, STALE
  }
}

export function overallOf(states: CheckState[]): Overall {
  if (!states.length) return "none";
  if (states.includes("failure")) return "failure";
  if (states.includes("pending")) return "pending";
  return states.includes("success") ? "success" : "none";
}

type PrNode = {
  number: number; state: string; isDraft: boolean; headRefOid: string; mergeable: string | null; mergeStateStatus?: string | null; maintainerCanModify: boolean; isCrossRepository?: boolean;
  commits?: { nodes?: { commit?: { oid?: string; checkSuites?: { nodes?: ({ status?: string; conclusion?: string | null; workflowRun?: { databaseId?: number | null; event?: string; workflow?: { name?: string } | null } | null } | null)[] }; statusCheckRollup?: { contexts?: { nodes?: Ctx[] } } | null } }[] };
};

/** The commit the checks belong to, only when it is the PR's head: CI state and approvable runs never come from another commit. */
function headCommit(node: PrNode): NonNullable<NonNullable<PrNode["commits"]>["nodes"]>[number]["commit"] {
  const c = node.commits?.nodes?.[0]?.commit;
  return c && c.oid === node.headRefOid ? c : undefined;
}

function suitesOf(node: PrNode): Suite[] {
  const out: Suite[] = [];
  for (const s of headCommit(node)?.checkSuites?.nodes ?? []) {
    const id = s?.workflowRun?.databaseId;
    if (s && typeof id === "number") out.push({ id, name: s.workflowRun?.workflow?.name ?? "", event: (s.workflowRun?.event ?? "").toLowerCase(), status: s.status ?? "", conclusion: s.conclusion ?? null });
  }
  return out;
}

/** Parses the repository object of a checks query; PRs that GitHub returned as null are left out. */
export function parseChecks(repo: string, repository: Record<string, PrNode | null>): PrChecks[] {
  const out: PrChecks[] = [];
  for (const node of Object.values(repository ?? {})) {
    if (!node || typeof node.number !== "number") continue;
    const head = headCommit(node);
    const ctx = head?.statusCheckRollup?.contexts?.nodes ?? [];
    const checks = ctx.filter((c) => c && !ownMergeCheck(c)).map(storedCheck);
    const suites = suitesOf(node);
    // Checks read for another commit, or workflow runs not yet finished at the head, are not "no CI": wait for them.
    const unsettled = !head || suites.some((x) => x.status !== "" && x.status !== "COMPLETED");
    const overall = overallOf(checks.map((c) => c.state));
    out.push({
      repo, number: node.number, head_oid: node.headRefOid, state: node.state, is_draft: !!node.isDraft,
      overall: unsettled && overall !== "failure" ? "pending" : overall, checks,
      mergeable: node.mergeable ?? null, merge_state: node.mergeStateStatus ?? null, maintainer_can_modify: !!node.maintainerCanModify,
      cross_repo: !!node.isCrossRepository, suites,
    });
  }
  return out;
}

/**
 * Stores checks rows and what follows from them (approvable runs). Each part reads its
 * rows in one query per batch and writes in multi-row statements: on Postgres every statement is a network round trip.
 * `checks-changed` goes only for PRs whose stored reading changed (readingsOf), in the same write: the CI read polls every
 * PR waiting on its checks each minute, and a reading that repeats the stored one gives the reducer nothing new.
 */
export async function saveChecks(db: Db, rows: PrChecks[], at = new Date().toISOString()): Promise<void> {
  // A PR read twice keeps its last reading: a multi-row upsert cannot touch one row twice.
  rows = [...new Map(rows.map((r) => [`${r.repo}#${r.number}`, r])).values()];
  if (!rows.length) return;
  const keys = rows.map((r) => ({ repo: r.repo, number: r.number }));
  // Read before the write lock is taken, so the lock covers only the database work.
  const recheckDenied = await githubIdentity(db) === "box";
  let before = new Map<string, Reading>();
  await db.write(async () => {
    before = await readingsOf(db, keys);
    await saveCheckRows(db, rows.map((r) => ({
      repo: r.repo, number: r.number, head_oid: r.head_oid, state: r.state, is_draft: r.is_draft ? 1 : 0, overall: r.overall, checks: JSON.stringify(r.checks),
      mergeable: r.mergeable, merge_state: r.merge_state ?? null, maintainer_can_modify: r.maintainer_can_modify ? 1 : 0, fetched_at: at,
      ci_started_at: ciStartedAt(r, before.get(`${r.repo}#${r.number}`), at),
    })), at);
    // Under the box identity no event says its permissions changed: a refused approval is tried again once a sync reads other waiting runs.
    await recordRuns(db, rows, at, { recheckDenied });
    const after = await readingsOf(db, keys);
    // A rerun marked after the read before this one (markChecksRerun) is settled by this read, even when the reading repeats.
    const reran = (k: string): boolean => { const b = before.get(k); return !!b?.rerunAt && !!b.fetchedAt && b.rerunAt >= b.fetchedAt; };
    const changed = rows.filter((r) => { const k = `${r.repo}#${r.number}`; return before.get(k)?.sig !== after.get(k)?.sig || reran(k); });
    await emitChecks(db, changed.map((r) => ({ repo: r.repo, number: r.number, head_oid: r.head_oid, overall: r.overall, checks: JSON.stringify(r.checks), mergeable: r.mergeable, merge_state: r.merge_state ?? null, read_at: at })));
  });
  await learnFlakesAfterRerun(db, rows, before, at);
}

/**
 * A PR's failed checks that pass at the same head after AutoCraft reran its failed jobs there (markChecksRerun) flaked: the tests and
 * locations the head's stored log read (pr_head_failures, made before the rerun) names for them are learned as flakes of the repo
 * (src/merge/flakes.ts). Only checks that turn passed in this reading count, so a repeated reading learns nothing.
 */
async function learnFlakesAfterRerun(db: Db, rows: PrChecks[], before: ReadonlyMap<string, Reading>, at: string): Promise<void> {
  for (const r of rows) {
    const b = before.get(`${r.repo}#${r.number}`);
    if (!b?.rerunAt || b.head !== r.head_oid) continue;
    const was = passedChecks(b.checks);
    const turned = new Set([...passedChecks(r.checks)].filter((n) => !was.has(n)));
    if (!turned.size) continue;
    const read = await loadPrHeadFailures(db, r.repo, r.head_oid);
    if (read?.state !== "read" || read.readAt > b.rerunAt) continue;
    await learnFlakes(db, r.repo, r.head_oid, passedSince(testsOf(read.keys, [...turned]), turned), new Date(at));
  }
}

/**
 * The stored row's `ci_started_at` after reading `r` at `at`: `at` when the reading shows CI starting there (a new head,
 * ciStartedIn, or runs that waited for approval at the head no longer waiting: someone approved them), else the stored one.
 */
function ciStartedAt(r: PrChecks, b: Reading | undefined, at: string): string | null {
  if (!b?.head || b.head !== r.head_oid || ciStartedIn(b.checks, r.checks)) return at;
  const waiting = new Set((r.suites ?? []).filter((x) => x.conclusion === "ACTION_REQUIRED").map((x) => x.id));
  return b.waiting.some((id) => !waiting.has(id)) ? at : b.ciStartedAt;
}

const parseStored = (text: string | null | undefined): StoredCheck[] => {
  try { const v = text ? (JSON.parse(text) as unknown) : []; return Array.isArray(v) ? (v as StoredCheck[]) : []; } catch { return []; }
};

type Reading = { sig: string; fetchedAt: string | null; rerunAt: string | null; head: string | null; checks: StoredCheck[]; waiting: number[]; ciStartedAt: string | null };

/**
 * What the item facts read of each PR's stored CI: its checks row and its runs waiting for approval, without the times of
 * the reads (`sig`), when the checks were last read, and when the failed runs of the stored head were last rerun.
 */
async function readingsOf(db: Db, keys: { repo: string; number: number }[]): Promise<Map<string, Reading>> {
  const [checks, runs] = await db.together(() => Promise.all([loadChecks(db, keys), loadRunApprovals(db, keys)]));
  const out = new Map<string, Reading>();
  for (const { repo, number } of keys) {
    const k = `${repo}#${number}`;
    const c = checks.get(k);
    const a = c ? runs.get(`${k}@${c.head_oid}`) : undefined;
    const sig = JSON.stringify([
      c ? [c.head_oid, c.state, c.is_draft, c.overall, c.checks, c.mergeable, c.merge_state ?? null, c.maintainer_can_modify] : null,
      a ? [a.head, a.runs, a.approved, a.reread, a.failed, a.crossRepo, a.approvedAt] : null,
    ]);
    out.set(k, {
      sig, fetchedAt: c?.fetched_at ?? null, rerunAt: c?.rerun_at ?? null, head: c?.head_oid ?? null, checks: parseStored(c?.checks),
      waiting: a?.runs.map((x) => x.id) ?? [], ciStartedAt: c?.ci_started_at ?? null,
    });
  }
  return out;
}

/** Fetches and stores the checks of the given PRs (all open PRs of the repo when none are given). */
export async function refreshChecks(db: Db, client: Querier, repo: string, numbers?: number[], log: (line: string) => void = () => {}): Promise<PrChecks[]> {
  const list = numbers ?? (await listItems(db, { repos: [repo], kind: "pr", states: ["OPEN"], inScope: true }, "ref")).map((r) => r.number);
  const all: PrChecks[] = [];
  // Rows are stored once BATCH_ROWS are read (and at the end), so the statements per PR stay a fraction of one.
  let unsaved: PrChecks[] = [];
  for (let i = 0; i < list.length; i += CHECKS_PER_QUERY) {
    const chunk = list.slice(i, i + CHECKS_PER_QUERY);
    let rows: PrChecks[];
    try {
      const data = await client.query(checksQuery(chunk), { owner: ownerOf(repo), name: repo });
      rows = parseChecks(repo, (data as { repository: Record<string, PrNode | null> }).repository);
    } catch (e) {
      // The rows read before a failed query are stored: a chunk that keeps failing loses only its own rows and the ones after it.
      if (unsaved.length) await saveChecks(db, unsaved).catch((s: unknown) => log(`checks: ${repo}: storing the rows read before the failed query failed: ${String((s as Error).message ?? s)}`));
      throw e;
    }
    unsaved.push(...rows);
    all.push(...rows);
    if (unsaved.length >= SAVE_CHECKS_ROWS) { await saveChecks(db, unsaved); unsaved = []; }
  }
  if (unsaved.length) await saveChecks(db, unsaved);
  log(`checks: ${repo}: ${all.length} PRs (${(["success", "failure", "pending", "none"] as const).map((o) => `${all.filter((r) => r.overall === o).length} ${o}`).join(", ")})`);
  return all;
}

/** The stored checks of a PR; `overall` reads "pending" while workflow runs wait for approval at that head (see overallAt). */
export async function checksOf(db: Db, repo: string, number: number): Promise<StoredChecks | undefined> {
  return (await checksOfAll(db, [{ repo, number }])).get(`${repo}#${number}`);
}

/** `failing`: the names of the checks stored as failed (none for an older row that kept no check names). */
export type StoredChecks = { head_oid: string; overall: Overall; mergeable: string | null; maintainer_can_modify: number | null; failing: string[] };

/**
 * checksOf for many PRs, by `repo#number`, in one wave whatever their number (the checks rows, the runs waiting for approval and the
 * repos' optional checks); a PR without stored checks has no entry.
 */
export async function checksOfAll(db: Db, refs: readonly { repo: string; number: number }[]): Promise<Map<string, StoredChecks>> {
  if (!refs.length) return new Map();
  const repos = [...new Set(refs.map((r) => r.repo))];
  const [rows, runs, optional] = await db.together(() => Promise.all([
    loadChecks(db, [...refs]), loadRunApprovals(db, [...refs]), Promise.all(repos.map(async (repo) => [repo, await optionalChecks(db, repo)] as const)),
  ]));
  const found = refs.flatMap((ref) => { const r = rows.get(`${ref.repo}#${ref.number}`); return r ? [{ ...ref, r }] : []; });
  const overall = overallsFrom(found.map(({ repo, number, r }) => ({ repo, number, head: r.head_oid, overall: r.overall })), { checks: rows, optional: new Map(optional), runs });
  return new Map(found.map(({ repo, number, r }) => [`${repo}#${number}`, { head_oid: r.head_oid, overall: overall.get(`${repo}#${number}`) as Overall, mergeable: r.mergeable, maintainer_can_modify: r.maintainer_can_modify, failing: parseStored(r.checks).filter((c) => c.state === "failure").map((c) => c.name) }]));
}
