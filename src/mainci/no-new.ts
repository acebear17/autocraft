// No new failures (design 4.3): while the default branch is red, a PR's (or batch PR's) CI counts as passing when every failing test
// or location it names is in the stored set of the default branch at the CI's base or at its current head. The logs are read whole
// (up to COMPARE_CAP per check, never shown to a model) with the CI fix's reader and parsed with the shared parser
// (src/core/failure-locations.ts); main's are read once per red head and kept (main_ci_failures), a PR head's once per head
// (pr_head_failures). Read-only on GitHub.
import type { Gh } from "../github/gh.ts";
import { gh as ghRead } from "../task/review/diff.ts";
import { readFailure, type CiFailure, type CompareRead, type FailedCheck, type Reading } from "../task/ci-logs.ts";
import { crashed, failedTargets, missedTests, summaryTests, testLocations } from "../core/failure-locations.ts";
import { optionalChecks } from "../optional-checks.ts";
import { optionalMatcher } from "../core/optional-checks.ts";
import { failureIds, failureKey, loadMainCiView, loadMainCiViews, type MainCiView, loadPrHeadFailures, loadPrHeadFailuresMany, saveMainFailures, savePrHeadFailures, type CheckFailures, type CheckRun, type MainFailures, type MainHead, type PrHeadFailures } from "../data/merge/index.ts";
import { SETTLED, type LatestMainHead } from "../data/mirror/index.ts";
import { logSignals } from "../task/ci-triage.ts";
import { slugOf } from "../owners.ts";
import { CI_CHECK_NAME } from "../autoci/report.ts";
import { loadCiStop } from "../data/build/index.ts";
import type { Db } from "../db/index.ts";
import type { FailingTest } from "../item/contract.ts";

/**
 * A red default-branch head a PR's failures are compared with: its sha, the checks that failed there, when it stops counting as red
 * with nothing new read (null: only a new result ends it), and when it was seen red (null: no check of the runs' creation).
 */
export type RedMain = { sha: string; failing: string[]; until: number | null; redAt: string | null };

/** Failures per check of one head. */
export type HeadFailures = Record<string, CheckFailures>;

/** Characters of failed-step text a comparison reads per check; a check with more counts as new. */
export const COMPARE_CAP = 2_000_000;

/**
 * How a comparison reads the logs at a head: AutoCraft CI's whole log comes from its build (build_task_logs), not from the check's
 * output, which holds only the failed steps' tails. Its build runs nothing after a failed step, but the failure does not stop the
 * other steps of a parallel run the step is in: the read takes every failed step, each with its own log, and names where the build
 * stopped (src/data/build/ci-runs.ts loadCiStop: a parallel run is one stop whichever of its steps failed). A check whose run
 * AutoCraft does not know cannot be compared.
 */
export function compareRead(db: Db, repo: string, head: string): CompareRead {
  return {
    cap: COMPARE_CAP,
    ownLog: async (c) => {
      if (c.name !== CI_CHECK_NAME) return null;
      const run = await loadCiStop(db, { repo, head, checkId: c.checkId === null ? null : String(c.checkId), maxBytes: COMPARE_CAP });
      if (!run) return { steps: [], stoppedAt: null, cut: false, bad: `no ${CI_CHECK_NAME} build is known at this head` };
      return { steps: run.failed.map((f) => ({ job: c.name, step: f.step, tail: f.text })), stoppedAt: run.stoppedAt, ...(run.stoppedRun && { stoppedRun: run.stoppedRun }), cut: run.cut };
    },
  };
}

/** The identity of a failure: each panicking test by name (its line moves with edits), a failure of no named test by file and line. */
const keyOf = (l: { file: string; line: number; test: string | null }): string => (l.test ? `test ${l.test}` : `${l.file}:${l.line}`);

/**
 * One failed check as a comparison reads it: per failed step its keys, the test targets cargo reports failed and whether a test binary
 * died; its failing tests (summary and panics), and why it cannot be compared.
 */
function checkFailures(c: FailedCheck): CheckFailures {
  const steps = c.steps.map((s) => ({ step: s.step, keys: [...new Set(testLocations(s.tail, Infinity, true).places.map(keyOf))], targets: failedTargets(s.tail), crash: crashed(s.tail) }));
  const text = c.steps.map((s) => s.tail).join("\n");
  const summary = summaryTests(text);
  const tests = [...new Set([...(summary ?? []), ...steps.flatMap((s) => s.keys.filter((k) => k.startsWith("test ")).map((k) => k.slice(5)))])];
  const bad = c.cut ? "its log is over the comparison's limit" : c.bad ?? missedTests(text);
  return {
    steps, tests, summary, bad, runId: c.runId, signals: logSignals(text), ...(c.run !== undefined && { run: c.run }), ...(c.passed && { passed: true as const }),
    ...(c.stoppedAt !== undefined && { stoppedAt: c.stoppedAt }), ...(c.stoppedRun && { stoppedRun: c.stoppedRun }),
  };
}

/**
 * A head's failed checks by name. Two workflows can each have a check of one name (an Actions check is named after its job); their
 * failures are kept together under it, and it counts as passed only when every one of them did. Runs that differ fold to the
 * strictest: none (a run that tested the branch alone) over the earliest `pull_request` run.
 */
export function headFailures(f: CiFailure): HeadFailures {
  const out: HeadFailures = {};
  for (const c of f.checks) {
    const next = checkFailures(c), prev = out[c.name];
    if (!prev || prev.passed) { if (!prev || !next.passed) out[c.name] = next; continue; }
    if (next.passed) continue;
    const signals = prev.signals && next.signals
      ? { infra: prev.signals.infra && next.signals.infra, build: prev.signals.build || next.signals.build, places: [...new Set([...prev.signals.places, ...next.signals.places])] }
      : prev.signals ?? next.signals;
    const run = prev.run === undefined || next.run === undefined ? prev.run ?? next.run
      : prev.run === null || next.run === null ? null
      : prev.run.createdAt <= next.run.createdAt ? prev.run : next.run;
    out[c.name] = {
      steps: [...prev.steps, ...next.steps], tests: [...new Set([...prev.tests, ...next.tests])],
      summary: prev.summary || next.summary ? [...new Set([...(prev.summary ?? []), ...(next.summary ?? [])])] : null,
      bad: prev.bad ?? next.bad, runId: prev.runId ?? next.runId,
      ...(signals && { signals }), ...(run !== undefined && { run }), ...((prev.stoppedAt ?? next.stoppedAt) !== undefined && { stoppedAt: prev.stoppedAt ?? next.stoppedAt }),
      ...((prev.stoppedRun ?? next.stoppedRun) && { stoppedRun: prev.stoppedRun ?? next.stoppedRun }),
    };
  }
  return out;
}

const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim().slice(0, 300);

const LABEL = /\s*\([^()]*\)\s*$/;
const SHARD = /\b\d+\s*\/\s*\d+\b/g;

/**
 * The job a check name stands for, whatever runner it ran on and however its tests were split: the trailing `(<runner label>)`
 * dropped and every shard `N/M` made `*`. A repo's default branch and its PRs can run one job on different labels with different
 * shard counts (`gate / test 4/4 (main-runners)` and `gate / test 3/4 (ubuntu-24.04)` are both `gate / test *`).
 */
export function checkFamily(name: string): string {
  return name.replace(LABEL, "").replace(SHARD, "*").replace(/\s+/g, " ").trim();
}

/** The runner label of a check name: its trailing parenthesised part, or "" when it has none. */
export function checkLabel(name: string): string {
  return /\(([^()]*)\)\s*$/.exec(name)?.[1]?.trim() ?? "";
}

/** Main's failures at its red head `sha`, read once and kept; `why` while a log cannot be read, `permanent` when GitHub no longer serves one. */
async function mainFailures(db: Db, gh: Gh, repo: string, sha: string, optional: string[], at: string): Promise<{ keys: HeadFailures } | { why: string; permanent: boolean }> {
  const view = await MainView.load(db, repo);
  const stored = view.failures(sha);
  // A head turns red at its first failed gate check, while the rest still run: a check that failed after the read is read again.
  const isOptional = optionalMatcher(optional);
  const late = stored?.state === "read" ? failedNames(view.row(sha)).filter((n) => !isOptional(n) && !(n in stored.keys)) : [];
  if (stored?.state === "read" && !late.length) return { keys: stored.keys };
  if (stored?.state === "gone") return { why: `main's failure log: ${stored.reason ?? "gone"}`, permanent: true };
  const reading = await readFailure(gh, repo, sha, optional, compareRead(db, repo, sha));
  if (reading.kind === "unread" && stored?.state === "read") return { keys: stored.keys };
  if (reading.kind === "unread") {
    const why = oneLine(reading.why);
    await saveMainFailures(db, { repo, headSha: sha, state: reading.permanent ? "gone" : "unread", keys: {}, reason: why, readAt: at });
    return { why: `main's failure log: ${why}`, permanent: reading.permanent };
  }
  const keys = reading.kind === "failure" ? headFailures(reading.failure) : { ...(stored?.state === "read" ? stored.keys : {}) };
  // A failed check the read cannot compare stands by its name (it adds no test or location), so it is not read again.
  for (const n of late) keys[n] ??= NO_RUN;
  await saveMainFailures(db, { repo, headSha: sha, state: "read", keys, reason: null, readAt: at });
  return { keys };
}

/** The checks the mirror saw failed at a default-branch head. */
function failedNames(head: MainHead | undefined): string[] {
  try { return head ? (JSON.parse(head.failing) as { name?: string }[]).flatMap((f) => (f.name ? [f.name] : [])) : []; } catch { return []; }
}

/**
 * A repo's default-branch heads and their stored failures as one read found them (loadMainCiView): what a comparison with the
 * default branch reads, in memory, however many heads it looks at.
 */
export class MainView {
  readonly #rows: Map<string, MainHead>;
  readonly #failures: Map<string, MainFailures>;

  private constructor(heads: readonly MainHead[], failures: Map<string, MainFailures>) {
    this.#rows = new Map(heads.map((h) => [h.head_sha, h]));
    this.#failures = failures;
  }

  static async load(db: Db, repo: string): Promise<MainView> {
    return MainView.of(await loadMainCiView(db, repo));
  }

  static of(v: MainCiView): MainView {
    return new MainView(v.heads, v.failures);
  }

  /** The views of `repos`, read in one round trip (loadMainCiViews). */
  static async loadMany(db: Db, repos: readonly string[]): Promise<Map<string, MainView>> {
    return new Map([...(await loadMainCiViews(db, repos))].map(([r, v]) => [r, MainView.of(v)]));
  }

  row(sha: string): MainHead | undefined {
    return this.#rows.get(sha);
  }

  /** The stored failures of head `sha`, or null when none were read. */
  failures(sha: string): MainFailures | null {
    return this.#failures.get(sha) ?? null;
  }

  /**
   * The newest head before `head` (by commit time, else first seen, then first seen) whose checks ended or once had a result: the
   * last commit before it that CI actually tested. Null when none is kept.
   */
  testedBefore(head: MainHead): MainHead | null {
    const key = head.committed_at ?? head.first_seen_at;
    let best: MainHead | null = null;
    for (const m of this.#rows.values()) {
      if (m.head_sha === head.head_sha || !(SETTLED.includes(m.state) || m.settled_state !== null)) continue;
      const k = m.committed_at ?? m.first_seen_at;
      if (!(k < key || (k === key && m.first_seen_at < head.first_seen_at))) continue;
      const bk = best && (best.committed_at ?? best.first_seen_at);
      if (!best || k > bk! || (k === bk && m.first_seen_at > best.first_seen_at)) best = m;
    }
    return best;
  }

  /** The head the latest poll saw (the newest read, then the newest first seen). */
  latest(): LatestMainHead | undefined {
    let best: MainHead | undefined;
    for (const m of this.#rows.values()) if (!best || m.updated_at > best.updated_at || (m.updated_at === best.updated_at && m.first_seen_at > best.first_seen_at)) best = m;
    return best && { head_sha: best.head_sha, state: best.state, committed_at: best.committed_at, updated_at: best.updated_at };
  }

  /** When each kept head was first seen and committed, oldest first (the no-new-failures rule's run bases). */
  times(): { head_sha: string; first_seen_at: string; committed_at: string | null }[] {
    return [...this.#rows.values()].sort((a, b) => (a.first_seen_at < b.first_seen_at ? -1 : a.first_seen_at > b.first_seen_at ? 1 : 0))
      .map((m) => ({ head_sha: m.head_sha, first_seen_at: m.first_seen_at, committed_at: m.committed_at }));
  }
}

/** Stored failures of a head that stays unread this long count as new (design 4.3). */
export const UNREAD_BOUND_MS = 24 * 3600_000;

/**
 * Core v2 (design 4.3): reads the failing tests and locations of the default-branch head `sha` once and stores them (keyed by test id
 * or location, whatever check reported them). The emitter calls it when a head settles red; a log that cannot be read is stored
 * unread and read again when this runs again.
 */
export async function recordMainFailures(db: Db, gh: Gh, repo: string, sha: string, now: Date = new Date()): Promise<"read" | "unread" | "gone"> {
  const r = await mainFailures(db, gh, repo, sha, await optionalChecks(db, repo), now.toISOString());
  if ("keys" in r) return "read";
  return r.permanent ? "gone" : "unread";
}

/**
 * The default-branch head whose result stands for `sha`: its own row, or for a head whose run was superseded (it tested nothing
 * and never had a result) the newest head before it that CI tested; null when none of them is kept.
 */
function testedHeadAt(view: MainView, sha: string): MainHead | null {
  const head = view.row(sha);
  if (head?.state !== "superseded" || head.settled_state) return head ?? null;
  return view.testedBefore(head);
}

/**
 * The checks that failed at the default-branch head `sha` by name (the mirror's and its stored read's); none when it is not red.
 * A superseded head has the checks of the newest head before it that CI tested.
 */
function checksRedAt(view: MainView, sha: string): Set<string> {
  const head = testedHeadAt(view, sha);
  if (!head || (head.state !== "red" && head.settled_state !== "red")) return new Set();
  const out = new Set<string>();
  try { for (const f of JSON.parse(head.failing) as { name?: string }[]) if (f.name) out.add(f.name); } catch { /* malformed: none by name */ }
  const stored = view.failures(head.head_sha);
  if (stored?.state === "read") for (const name of Object.keys(stored.keys)) out.add(name);
  return out;
}

/**
 * Whether the default branch fails each of `checks` by job (checkFamily) at its newest head whose CI ended: the latest head the
 * poll saw, or while its CI still runs, the newest head before it that CI tested. False for no checks or no such head.
 */
export async function checksRedOnDefault(db: Db, repo: string, checks: readonly string[]): Promise<boolean> {
  if (!checks.length) return false;
  const view = await MainView.load(db, repo);
  const latest = view.latest();
  if (!latest) return false;
  let sha = latest.head_sha;
  if (latest.state === "running" || latest.state === "none") {
    const row = view.row(sha);
    const before = row ? view.testedBefore(row) : null;
    if (!before) return false;
    sha = before.head_sha;
  }
  const red = new Set([...checksRedAt(view, sha)].map(checkFamily));
  return checks.every((c) => red.has(checkFamily(c)));
}

/**
 * What one default-branch head contributes: its failing set, nothing when it is green or its log is gone, `unknown` while unread.
 * A superseded head contributes the set of the newest head before it that CI tested, nothing when none is kept.
 */
function setAt(view: MainView, sha: string, now: number): Set<string> | "unknown" | "late" {
  const own = view.row(sha);
  const head = own?.state === "superseded" && !own.settled_state ? view.testedBefore(own) : own;
  if (own && !head) return new Set();
  if (head && head.state !== "red" && head.settled_state !== "red") return new Set();
  const stored = view.failures(head?.head_sha ?? sha);
  if (stored?.state === "read") return failureIds(stored.keys);
  if (stored?.state === "gone") return new Set();
  const since = Date.parse(head?.state_changed_at ?? stored?.readAt ?? "");
  return Number.isFinite(since) && now - since >= UNREAD_BOUND_MS ? "late" : "unknown";
}

/** Reads a PR head's failed checks (src/task/ci-logs.ts readFailure with the comparison's cap). */
export type HeadRead = (db: Db, repo: string, head: string) => Promise<Reading>;

type RunJson = { event?: string; run_attempt?: number; created_at?: string; pull_requests?: { head?: { sha?: string }; base?: { sha?: string } }[] };
const SHA = /^[0-9a-f]{40}$/;

/** The base commit a run names for the PRs at `head`, when they all name the same one (a fork's run often names none). */
function baseOfRun(run: RunJson, head: string): { base?: string } {
  const bases = new Set((run.pull_requests ?? []).filter((p) => p.head?.sha === head).map((p) => p.base?.sha ?? ""));
  const [base] = bases;
  return bases.size === 1 && base !== undefined && SHA.test(base) ? { base } : {};
}

/**
 * The workflow run of each failed check, which fixes the default-branch head its CI tested: a `pull_request` run tests the PR
 * merged with the default branch as it was when GitHub made the run, and a rerun keeps that merge commit. Any other event tests
 * the branch alone (null). One read per run.
 */
async function withRuns(gh: Gh, repo: string, r: Reading): Promise<Reading> {
  if (r.kind !== "failure") return r;
  const runs = new Map<number, CheckRun | null>();
  for (const c of r.failure.checks) {
    if (c.runId === null) continue;
    if (!runs.has(c.runId)) {
      const run = JSON.parse(await gh(["api", `repos/${slugOf(repo)}/actions/runs/${c.runId}`])) as RunJson;
      runs.set(c.runId, run.event === "pull_request" && typeof run.created_at === "string" ? { attempt: typeof run.run_attempt === "number" ? run.run_attempt : 1, createdAt: run.created_at, ...baseOfRun(run, r.failure.head) } : null);
    }
    c.run = runs.get(c.runId)!;
  }
  return r;
}

const readHeadLive: HeadRead = async (db, repo, head) => {
  const ghText: Gh = async (args) => {
    const r = await ghRead(args);
    if (r.code !== 0) throw new Error(r.err.trim().split("\n")[0] || `gh exited ${r.code}`);
    return r.out;
  };
  try { return await withRuns(ghText, repo, await readFailure(ghText, repo, head, await optionalChecks(db, repo), compareRead(db, repo, head))); }
  catch (e) { return { kind: "unread", why: oneLine(String((e as Error).message ?? e)), failure: { head, checks: [] }, permanent: false }; }
};
export const readHead: HeadRead = readHeadLive;

/**
 * How noNewFailures reads a PR head's logs inside a transaction. With `missed`, it never reads GitHub there: it takes the
 * reading `given` holds for the head (read before the transaction, by `headReadKey`), or calls `missed` and answers unknown.
 * Without it, the logs are read in place.
 */
/**
 * `stored`: the stored reads a caller already holds, from the same snapshot: a PR head's stored failures (undefined: not held,
 * read here) and a repo's latest default-branch head.
 */
export type HeadReadsInTx = { given?: ReadonlyMap<string, Reading>; missed?: () => void; stored?: StoredReads };
export type StoredReads = {
  prHead?: (repo: string, head: string) => PrHeadFailures | null | undefined; latestMain?: (repo: string) => LatestMainHead | null | undefined;
  /** A repo's default-branch view as the caller's load read it (MainView.loadMany): read once per repo for all its comparisons. */
  mainView?: (repo: string) => Promise<MainView>;
};

const storedPrHead = (db: Db, repo: string, head: string, s?: StoredReads): Promise<PrHeadFailures | null> => {
  const held = s?.prHead?.(repo, head);
  return held !== undefined ? Promise.resolve(held) : loadPrHeadFailures(db, repo, head);
};

export const headReadKey = (repo: string, head: string): string => `${repo}@${head}`;

/**
 * `byName`: a failing check whose log names nothing to compare counts as the default branch's where the same job (checkFamily)
 * failed there by name: at the CI's base, a head its run's merge commit may hold, or the current head. Only readings that make an item wait
 * for the default branch or update from it use this (src/item/facts.ts fromDefault); the reading a merge takes never does.
 */
export type CompareOptions = HeadReadsInTx & { byName?: boolean };

/** Parsed failures of PR heads already read, by `<repo>@<head>`; a head's logs do not change once its CI is red. Unread ones are not kept. */
const headReads = new Map<string, HeadFailures>();
const HEAD_READS_MAX = 500;

const bare = (k: string): string => (k.startsWith("test ") ? k.slice(5) : k);

/**
 * The tests and locations one failed check of a PR head names, as failing entries: none when the run of its name the read took
 * passed; null when the check cannot be compared.
 */
function entriesOf(c: CheckFailures | undefined): FailingTest[] | null {
  if (c?.passed) return [];
  if (!c || c.bad) return null;
  const keys = new Set<string>(c.tests);
  for (const s of c.steps) for (const k of s.keys) keys.add(bare(k));
  return keys.size ? [...keys].map((id) => ({ id })) : null;
}

/** The stand-in for a failing check the head's read has no failed run of (a commit status, or a check that ended after the read). */
const NO_RUN: CheckFailures = { steps: [], tests: [], summary: null, bad: "no failed check run of this name at the head", runId: null };

/**
 * The parsed failed logs of a PR head that name each of `checks`: from this process, else the stored read, else read from
 * GitHub and stored. A read that lacks a failing check (made while it still ran) is read again once; a check the new read
 * still lacks is stored as one that cannot be compared. `unknown` while a log is unread, false (new) once it stayed unread past
 * UNREAD_BOUND_MS or GitHub no longer serves it.
 */
async function prHeadRead(db: Db, repo: string, head: string, checks: readonly string[], now: number, read: HeadRead, o: HeadReadsInTx): Promise<HeadFailures | "unknown" | false> {
  const key = headReadKey(repo, head);
  const covers = (h: HeadFailures): boolean => checks.every((c) => c in h);
  const remember = (keys: HeadFailures): HeadFailures => {
    if (headReads.size >= HEAD_READS_MAX) headReads.delete(headReads.keys().next().value!);
    headReads.set(key, keys);
    return keys;
  };
  const memo = headReads.get(key);
  if (memo && covers(memo)) return memo;
  // Every core job is its own process, so the stored read of the head stands in for the logs across processes.
  const stored = await storedPrHead(db, repo, head, o.stored);
  if (stored?.state === "read" && covers(stored.keys)) return remember(stored.keys);
  const given = o.missed && db.inTransaction() ? o.given?.get(key) : undefined;
  if (o.missed && db.inTransaction() && !given) {
    // GitHub is not read under the transaction's locks: the caller reads the head after its commit.
    o.missed();
    return stored?.state === "unread" && now - Date.parse(stored.readAt) >= UNREAD_BOUND_MS ? false : "unknown";
  }
  const r = given ?? (await read(db, repo, head));
  const stamp = new Date(now).toISOString();
  if (r.kind === "failure") {
    const keys = headFailures(r.failure);
    for (const c of checks) keys[c] ??= NO_RUN;
    await savePrHeadFailures(db, { repo, headSha: head, state: "read", keys, reason: null, readAt: stamp });
    return remember(keys);
  }
  if (r.kind === "unread" && !r.permanent) {
    // The first unread read of the head is stored, so the bound holds across restarts; a read in between starts it again.
    if (stored?.state !== "unread") await savePrHeadFailures(db, { repo, headSha: head, state: "unread", keys: {}, reason: oneLine(r.why), readAt: stamp });
    else if (now - Date.parse(stored.readAt) >= UNREAD_BOUND_MS) return false;
    return "unknown";
  }
  return false;
}

/** The parsed failed logs of a PR head as already read (this process or stored), with no GitHub read; null when none is. */
export async function knownHeadRead(db: Db, repo: string, head: string, s?: StoredReads): Promise<HeadFailures | null> {
  const memo = headReads.get(headReadKey(repo, head));
  if (memo) return memo;
  const stored = await storedPrHead(db, repo, head, s);
  return stored?.state === "read" ? stored.keys : null;
}

/**
 * The default-branch heads a `pull_request` run may have merged the PR with: the base the run names, when AutoCraft saw that head;
 * else the newest head AutoCraft saw by the run's creation, and any later-seen head whose commit time is not after it (pushed before
 * the run, seen after). None when no head was seen by then.
 */
function basesOfRun(heads: readonly { head_sha: string; first_seen_at: string; committed_at: string | null }[], run: CheckRun): string[] {
  if (run.base !== undefined && heads.some((h) => h.head_sha === run.base)) return [run.base];
  const t = Date.parse(run.createdAt);
  let seen: { head_sha: string; first_seen_at: string } | null = null;
  for (const h of heads) if (Date.parse(h.first_seen_at) <= t && (!seen || h.first_seen_at > seen.first_seen_at)) seen = h;
  if (!seen) return [];
  const pushed = heads.filter((h) => h.first_seen_at > seen.first_seen_at && h.committed_at !== null && Date.parse(h.committed_at) <= t);
  return [seen.head_sha, ...pushed.map((h) => h.head_sha)];
}

/**
 * Core v2 (design 4.3, T1.11): whether every failing test or location of a PR's (or batch's) CI is in the stored set for the
 * default branch at the CI's base; `unknown` while a log is unread (read again when the run settles), and new once it has stayed
 * unread past UNREAD_BOUND_MS. Check names play no part in the comparison: a failing entry the mirror names by check alone
 * (`check:<name>`, src/item/facts.ts ciSummary) is turned into the tests and locations the head's failed log names (stored per head
 * in pr_head_failures and kept in process). A check whose log cannot be read yet makes the answer unknown, and new once the head's
 * logs have stayed unread past UNREAD_BOUND_MS since the first unread read; one GitHub no longer serves, one that names nothing or
 * one over the comparison's limit makes it new (with `byName`, it is compared by its name instead). A check that several runs
 * carry is read from one of them (src/task/ci-logs.ts oneRunPerName); when that run passed, the check fails nothing here. A check
 * whose build stops after a failure (AutoCraft CI: no step after the failed one, or after the parallel run it is in, whose failed
 * steps are all read) never ran the later steps, so its failures count only at a default-branch head where the
 * same check stopped at the same step, a parallel run being one stop whichever of its steps failed. `targets` are a red-main PR's target failures (design 4.4):
 * they count as red, never as not new.
 *
 * The CI's base: for a batch PR `at.base`, or the default branch's current head. For a PR (`at.base` null) each check's own run
 * decides: a `pull_request` run tested the PR merged with the default branch as it was when GitHub made the run (a rerun keeps that
 * merge commit), so its failures count only where they fail at that head; a run of another event tested the branch alone, so its
 * failures are new. A PR whose CI ran before the default branch broke a test, and that broke the same test itself, is not excused
 * by the default branch failing it now. Entries no run is known for (not read from a check) compare with the current head.
 */
export async function noNewFailures(db: Db, repo: string, at: { head: string; base: string | null }, failingIn: FailingTest[], targets: FailingTest[] | null = null, now: number = Date.now(), read: HeadRead = readHead, o: CompareOptions = {}): Promise<boolean | "unknown"> {
  if (!failingIn.length) return true;
  const isCheck = (f: FailingTest): boolean => f.id.startsWith("check:") && f.check !== undefined;
  /**
   * `run`: undefined when no run is known for the entry; null when its run tested no merge with the default branch. `name`: a
   * check compared by its name (`byName`). `stop`: the check stopped at that step, or at that parallel run whichever of its steps
   * failed (AutoCraft CI), so the entry counts only at a default-branch head where the same check stopped there too: the steps
   * after it ran on neither.
   */
  type Stop = { check: string; step: string; run?: string[] };
  let failing: { f: FailingTest; run?: CheckRun | null; name?: string; stop?: Stop }[] = failingIn.map((f) => ({ f }));
  if (failingIn.some(isCheck)) {
    const pr = await prHeadRead(db, repo, at.head, [...new Set(failingIn.filter(isCheck).map((f) => f.check!))], now, read, o);
    if (pr !== "unknown" && pr !== false) {
      const out: typeof failing = [];
      for (const f of failingIn) {
        if (!isCheck(f)) { out.push({ f }); continue; }
        const c = pr[f.check!];
        const e = entriesOf(c);
        const stop = c?.stoppedAt !== undefined ? { stop: { check: f.check!, step: c.stoppedAt, ...(c.stoppedRun && { run: c.stoppedRun }) } } : {};
        if (!e) {
          if (!o.byName) return false;
          out.push({ f, name: f.check!, ...(c?.run !== undefined && { run: c.run }), ...stop });
          continue;
        }
        out.push(...e.map((x) => ({ f: { ...x, check: f.check }, ...(at.base === null && c!.run !== undefined && { run: c!.run }), ...stop })));
      }
      failing = out;
    } else return pr;
  }
  const norm = (f: FailingTest): string[] => failureKey(f).map(bare);
  const target = new Set((targets ?? []).flatMap(norm));
  if (failing.some(({ f }) => norm(f).some((k) => target.has(k)))) return false;
  if (failing.some((x) => x.run === null && !x.name)) return false;
  const held = o.stored?.latestMain?.(repo);
  // Every head and stored failure the comparison may look at, in one read.
  const view = await (o.stored?.mainView?.(repo) ?? MainView.load(db, repo));
  const current = held !== undefined ? held ?? undefined : view.latest();
  const heads = failing.some((x) => x.run) ? view.times() : [];
  const sets = new Map<string, Set<string> | "unknown" | "late">();
  const setOf = async (sha: string): Promise<Set<string> | "unknown" | "late"> => {
    let x = sets.get(sha);
    if (x === undefined) {
      const s = setAt(view, sha, now);
      sets.set(sha, x = typeof s === "string" ? s : new Set([...s].map(bare)));
    }
    return x;
  };
  // By job (checkFamily), so the same job on the default branch's runner label or shard split counts as the same check.
  const namesOf = async (sha: string): Promise<Set<string>> => new Set([...checksRedAt(view, sha)].map(checkFamily));
  /**
   * Whether the default branch's head `sha` stopped the entry's check where the entry's head did; true for an entry of any other
   * check. Either read's parallel run holds the other's step: a read stored before stops were named by their run has a failed
   * step's own name. An entry whose stop names its own run (even one step alone: the run's other steps never ran) is matched only
   * through that run, never through the default branch's run holding its step.
   */
  const sameStop = async (sha: string, stop: Stop | undefined): Promise<boolean> => {
    if (!stop) return true;
    const m = view.failures(testedHeadAt(view, sha)?.head_sha ?? sha);
    const there = m?.state === "read" ? m.keys[stop.check] : undefined;
    if (there?.stoppedAt === undefined) return false;
    return there.stoppedAt === stop.step || !!stop.run?.includes(there.stoppedAt) || (!stop.run && !!there.stoppedRun?.includes(stop.step));
  };
  let unread = false, outside = false;
  for (const { f, run, name, stop } of failing) {
    if (name) {
      const shas = [...new Set([...(run ? basesOfRun(heads, run) : []), at.base, current?.head_sha].filter((s): s is string => !!s))];
      let any = false;
      for (const sha of shas) if ((await namesOf(sha)).has(checkFamily(name)) && (await sameStop(sha, stop))) any = true;
      if (!any) outside = true;
      continue;
    }
    const keys = norm(f);
    const has = (s: Set<string> | "unknown" | "late"): boolean => {
      if (s === "unknown") { unread = true; return false; }
      return s !== "late" && keys.some((k) => s.has(k));
    };
    if (run) {
      // In the set of every head the run's merge commit may hold.
      const bases = basesOfRun(heads, run);
      if (!bases.length) { outside = true; continue; }
      let all = true;
      for (const sha of bases) if (!has(await setOf(sha)) || !(await sameStop(sha, stop))) all = false;
      if (!all) outside = true;
      continue;
    }
    const shas = [...new Set([at.base, current?.head_sha].filter((s): s is string => !!s))];
    let any = false;
    for (const sha of shas) if (has(await setOf(sha)) && (await sameStop(sha, stop))) any = true;
    if (!any) outside = true;
  }
  if (!outside) return true;
  return unread ? "unknown" : false;
}
/**
 * The failing required checks of a PR (or batch PR) head that its merge may accept, by the core's no-new-failures reading (the item
 * facts' `noNewFailures`): every one when noNewFailures finds all their tests and locations in the default branch's stored set at
 * `at.base` or at its current head, none when one is new, `unknown` while a log is unread. For a red-main PR (`targets`, design 4.4
 * step 3) none while a target check fails or no target is known.
 */
export async function excusedChecks(db: Db, repo: string, at: { head: string; base: string | null }, failing: readonly string[], targets: readonly FailingTest[] | null, now: number = Date.now(), read: HeadRead = readHead): Promise<string[] | "unknown"> {
  if (!failing.length) return [];
  if (targets) {
    if (!targets.length) return [];
    const targetChecks = new Set(targets.flatMap((t) => (t.check ? [t.check] : [])));
    if (failing.some((c) => targetChecks.has(c))) return [];
  }
  const r = await noNewFailures(db, repo, at, failing.map((c) => ({ id: `check:${c}`, check: c })), null, now, read);
  return r === "unknown" ? "unknown" : r ? [...failing] : [];
}

// ---- merge train cars -----------------------------------------------------------------------------------------------------
// A car is compared with the commit it is built on: the tip of the car below (its failing set is that car's own tip read, a
// pr_head_failures row like a PR head's) or, for the bottom car, the default branch head (main_ci_failures). So a red default branch
// never stops a car, and a failure a car below brought in is not counted again in the cars above it.

/**
 * The failing tests and locations of default-branch head `sha` as failing entries: none when it is green or its log is gone, `unread`
 * while a log is unread. A head whose run was superseded carries the failures of the newest head before it that CI tested.
 */
export async function mainFailingAt(db: Db, repo: string, sha: string, now: number = Date.now()): Promise<FailingTest[] | "unread"> {
  const set = setAt(await MainView.load(db, repo), sha, now);
  if (set === "unknown") return "unread";
  // Unread past the bound: the head counts as failing nothing, so every failure of a car on it is new.
  if (set === "late") return [];
  return [...set].map((id) => ({ id: bare(id) }));
}

/** Whether default-branch head `sha`'s failing set is read (mainFailingAt counts a set unread past its bound as empty). */
export async function mainFailingKnown(db: Db, repo: string, sha: string, now: number = Date.now()): Promise<boolean> {
  const set = setAt(await MainView.load(db, repo), sha, now);
  return set !== "unknown" && set !== "late";
}

/** The failing tests and locations of a car tip (or PR head) as already read and stored, or `unread` when no read is stored. */
export async function headFailingAt(db: Db, repo: string, sha: string): Promise<FailingTest[] | "unread"> {
  const keys = await knownHeadRead(db, repo, sha);
  return keys ? failingOf(keys) : "unread";
}

/**
 * headFailingAt for many heads of one repo, by head: the reads this process holds, then the stored ones in one statement. Each read
 * also names `checks`, every check it holds (one whose rerun passed has no failing entry): a check red now that is not among them
 * failed after the read was taken.
 */
export async function headFailingAtAll(db: Db, repo: string, shas: readonly string[]): Promise<Map<string, { failing: FailingTest[]; checks: string[] } | "unread">> {
  const out = new Map<string, { failing: FailingTest[]; checks: string[] } | "unread">();
  const rest: string[] = [];
  for (const sha of new Set(shas)) {
    const memo = headReads.get(headReadKey(repo, sha));
    if (memo) out.set(sha, { failing: failingOf(memo), checks: Object.keys(memo) });
    else rest.push(sha);
  }
  const stored = await loadPrHeadFailuresMany(db, repo, rest);
  for (const sha of rest) {
    const s = stored.get(sha);
    out.set(sha, s?.state === "read" ? { failing: failingOf(s.keys), checks: Object.keys(s.keys) } : "unread");
  }
  return out;
}

/** A head's read failures as failing entries, per check. */
function failingOf(keys: HeadFailures): FailingTest[] {
  const out: FailingTest[] = [];
  for (const [check, c] of Object.entries(keys)) {
    const e = entriesOf(c);
    // A check that cannot be compared stays by its name, so it matches only the same check failing at the other commit.
    out.push(...(e ?? [{ id: `check:${check}` }]).map((x) => ({ ...x, check })));
  }
  return out;
}

/**
 * The entries of `tip` that `baseline` does not fail, by test or location (check names play no part, as in noNewFailures). A check
 * stored by its name alone (`check:<name>`, no test or location named) cannot be compared and always counts as new, as do a red-main
 * PR's `targets` whatever the baseline holds.
 */
export function newAgainst(tip: readonly FailingTest[], baseline: readonly FailingTest[], targets: readonly FailingTest[] = []): FailingTest[] {
  const norm = (f: FailingTest): string[] => failureKey(f).map(bare);
  const base = new Set(baseline.flatMap(norm));
  const target = new Set(targets.flatMap(norm));
  return tip.filter((f) => f.id.startsWith("check:") || norm(f).some((k) => target.has(k)) || !norm(f).some((k) => base.has(k)));
}
