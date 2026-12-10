// The core's CI read: the checks of open pull requests with a goal, read from GitHub into pr_checks, where the item facts
// read CI (src/item/facts.ts ciSummary). Run by the merge job (src/runner/core-steps.ts mergeStep). Storing a reading
// emits `checks-changed` (src/github/pr-checks.ts saveChecks), so the reducer re-reads the item; its facts make the
// no-new-failures comparison while main is red. A mergeable state that became known emits `mergeable-changed`.
import type { Db } from "../db/index.ts";
import type { Querier } from "../mirror.ts";
import { CHECKS_PER_QUERY, parseChecks, prChecksFields, refreshChecks, saveChecks, type Overall, type PrChecks } from "../github/pr-checks.ts";
import { ciReadRows, type CiReadRow } from "../data/item/index.ts";
import { SAVE_CHECKS_ROWS } from "../data/mirror/index.ts";
import { perAlias, type Answer, type Field } from "../github/aliased.ts";
import { ownerOf } from "../owners.ts";
import { emit } from "./events.ts";
import { loadUnknownMarks, noteUnknown, requestUnknown, restMergeable, type RestRead } from "../merge/mergeable.ts";
import { CI_READ_PER_REPO, type ItemEvent } from "./contract.ts";

/** Least time between two reads of a PR's checks that only poll (CORE_TIMERS "CI read" in src/stages/registry.ts). */
export const CI_READ_MS = 60_000;
export { CI_READ_PER_REPO };

/** GitHub's statusCheckRollup state as the stored overall it should read. */
function overallOfRollup(state: string | null): Overall {
  switch (state) {
    case "SUCCESS": return "success";
    case "FAILURE": case "ERROR": return "failure";
    case "PENDING": case "EXPECTED": return "pending";
    default: return "none";
  }
}

/**
 * The stored overall as GitHub's rollup states it: checks that all ran SKIPPED or NEUTRAL roll up to SUCCESS, where
 * overallOf (src/github/pr-checks.ts) stores "none" for them.
 */
function storedAsRollup(r: CiReadRow): string | null {
  return r.overall === "none" && r.anyChecks ? "success" : r.overall;
}

const knownMergeable = (m: string | null): boolean => m === "MERGEABLE" || m === "CONFLICTING";

/**
 * Whether the mirror's rollup differs from the stored checks, which leave out AutoCraft's own merge check. While that check is in
 * progress the rollup reads PENDING whatever the other checks do (a failure still reads FAILURE), so it cannot show the others
 * going green: a stored pending or failure is read again, a stored green or none is not.
 */
function rollupDiffers(r: CiReadRow): boolean {
  const stored = storedAsRollup(r);
  if (r.ownPending && overallOfRollup(r.ciState) === "pending") return stored === "failure" || stored === "pending";
  return overallOfRollup(r.ciState) !== stored;
}

/**
 * Whether a PR's checks are due for a read: none stored at the mirror's head (read at once), or, at least CI_READ_MS after the
 * last read, the mirror's CI state differs from the stored one (a check event the mirror saw; rollupDiffers), the item waits `ci` on its head,
 * or GitHub had not computed the mergeable state (reading the PR again asks GitHub for it).
 */
export function ciReadIsDue(r: CiReadRow, nowMs: number): boolean {
  if (r.head === null) return false;
  if (r.checksHead !== r.head || r.fetchedAt === null) return true;
  if (nowMs - Date.parse(r.fetchedAt) < CI_READ_MS) return false;
  return rollupDiffers(r)
    || (r.waitKind === "ci" && (r.waitRef ?? "").startsWith("head:"))
    || !knownMergeable(r.mergeable);
}

/**
 * Where a PR comes in a repo's read within its group: the items AutoCraft works on first (in the merge queue or a car, then
 * approved, then started), so the per-repo cap never leaves their heads unread behind the repo's other open PRs.
 */
function readRank(r: CiReadRow): number {
  return r.queued ? 0 : r.approved ? 1 : r.started ? 2 : 3;
}

/** Whether a PR has no reading at its head (none stored, or one for an older head): its wait for the read is the longest. */
const unreadHead = (r: CiReadRow): boolean => r.fetchedAt === null || r.checksHead !== r.head;

/**
 * A repo's due PRs in the order the cap cuts them: heads with no reading first, then the re-reads, each group with the items
 * AutoCraft works on first (readRank), then the longest unread, then by number. A head never read goes before every re-read, so
 * re-reads of the items that wait on CI (due again each period) cannot keep it out of the cap.
 */
export function readOrder(rows: readonly CiReadRow[]): CiReadRow[] {
  const when = (r: CiReadRow): number => (unreadHead(r) ? -Infinity : Date.parse(r.fetchedAt!));
  return [...rows].sort((a, b) => Number(unreadHead(b)) - Number(unreadHead(a)) || readRank(a) - readRank(b) || when(a) - when(b) || a.number - b.number);
}

/**
 * The PRs due for a read, by repo: at most CI_READ_PER_REPO per repo, in readOrder.
 */
export async function ciReadDue(db: Db, now: string): Promise<Map<string, CiReadRow[]>> {
  const nowMs = Date.parse(now);
  const byRepo = new Map<string, CiReadRow[]>();
  for (const r of await ciReadRows(db)) {
    if (!ciReadIsDue(r, nowMs)) continue;
    const list = byRepo.get(r.repo) ?? [];
    list.push(r);
    byRepo.set(r.repo, list);
  }
  for (const [repo, list] of byRepo) byRepo.set(repo, readOrder(list).slice(0, CI_READ_PER_REPO));
  return byRepo;
}

/** Whether any PR is due for a read (the merge job's schedule). */
export async function ciReadWork(db: Db, now: string): Promise<boolean> {
  const nowMs = Date.parse(now);
  return (await ciReadRows(db)).some((r) => ciReadIsDue(r, nowMs));
}

/** One repo's CI read: the PRs read, its error, and `left` when the job's time ran out before part of it was read. */
export type CiReadPass = { repo: string; read: number; error?: string; left?: true };

/** The checks of PRs `numbers` of `repo` as one aliased field (prChecksFields in src/github/pr-checks.ts) under the repo. */
export function checksField(repo: string, numbers: number[], owner: string = ownerOf(repo)): Field {
  return { vars: { o: owner, n: repo }, decl: "$o: String!, $n: String!", body: `repository(owner: $o, name: $n) {${prChecksFields(numbers)}}` };
}

type Part = { repo: string; numbers: number[]; field: Field };

/** When a due PR's checks were last read: never counts as the longest ago. */
const readAt = (r: { fetchedAt?: string | null }): number => (r.fetchedAt == null ? -Infinity : Date.parse(r.fetchedAt));

/**
 * The queries of one CI read: each repo's due PRs in parts of at most CHECKS_PER_QUERY, packed into queries of at most
 * CHECKS_PER_QUERY PRs, so most minutes need one query whatever the number of repos. The repos come in the order of their
 * oldest due reading, then by name: a read cut short at time-up (readCi) leaves the repos it did not reach first for the next
 * one, so no repo waits behind the same first query job after job. A repo whose field cannot be built (no known owner) comes
 * back in `failed`.
 */
export function readPlan(due: ReadonlyMap<string, readonly { number: number; fetchedAt?: string | null }[]>): { queries: Part[][]; failed: Map<string, string> } {
  const queries: Part[][] = [];
  const failed = new Map<string, string>();
  let size = CHECKS_PER_QUERY;
  const oldest = new Map([...due].map(([repo, rows]) => [repo, Math.min(...rows.map(readAt))]));
  for (const [repo, rows] of [...due].sort(([a], [b]) => oldest.get(a)! - oldest.get(b)! || a.localeCompare(b))) {
    const numbers = rows.map((r) => r.number);
    for (let i = 0; i < numbers.length; i += CHECKS_PER_QUERY) {
      const part = numbers.slice(i, i + CHECKS_PER_QUERY);
      let field: Field;
      try { field = checksField(repo, part); } catch (e) { failed.set(repo, e instanceof Error ? e.message : String(e)); break; }
      if (size + part.length > CHECKS_PER_QUERY) { queries.push([]); size = 0; }
      queries[queries.length - 1]!.push({ repo, numbers: part, field });
      size += part.length;
    }
  }
  return { queries, failed };
}

/** Adds `error` to the error `repo` already has, so a later part of the repo does not replace an earlier part's. */
function addError(failed: Map<string, string>, repo: string, error: string): void {
  const before = failed.get(repo);
  failed.set(repo, before === undefined ? error : before.split("; ").includes(error) ? before : `${before}; ${error}`);
}

/**
 * Reads the checks of the PRs due, several repos per query (readPlan), stores them together, then follows up each repo's
 * mergeable states; a repo whose read fails is reported in its pass and the others go on. A query GitHub fails as a whole is
 * asked again one repo at a time (src/github/aliased.ts perAlias), so a repo that cannot be read fails only its own pass; a
 * rate limit fails every repo of the queries it stops. A repo read in several parts keeps the parts that read when another
 * fails: they are stored and followed up, and its pass reports the failed part's error with the count it read. A due PR the
 * answer has no node for (GitHub returned it, or the repository, as null) is an error of its repo's pass too, beside what it read.
 * `querier` is called only when a PR is due. A PR whose mergeable state stayed unknown for READS_BEFORE_REQUEST reads is
 * requested once per head through `rest` (src/merge/mergeable.ts; null: never): an answer is read back with its checks, and no
 * answer marks it stuck and emits `mergeable-changed` (unknown), so next() takes it up.
 * `o.timeUp` is asked before each query after the first: once true, or once asking it fails, no further query is sent, what was
 * read is stored and followed up as above, and each repo with a part not read comes back with `left` (and no error of its own);
 * its PRs stay due, and readPlan puts it first in the next read.
 */
export async function readCi(db: Db, querier: () => Querier, now: string, log: (line: string) => void = () => {}, rest: RestRead | null = restMergeable, o: { timeUp?: () => Promise<boolean> } = {}): Promise<CiReadPass[]> {
  const due = await ciReadDue(db, now);
  if (!due.size) return [];
  const q = querier();
  const { queries, failed } = readPlan(due);
  const read = new Map<string, PrChecks[]>();
  const left = new Set<string>();
  let sent = queries.length;
  // A time check that fails counts as time up: what was read is still stored, and the rest waits for the next job.
  const timeUp = async (): Promise<boolean> => {
    try {
      return !!o.timeUp && (await o.timeUp());
    } catch (e) {
      log(`CI read: the job's time could not be read (${e instanceof Error ? e.message : String(e)}); the rest waits for the next job`);
      return true;
    }
  };
  for (const [i, parts] of queries.entries()) {
    if (i > 0 && (await timeUp())) {
      sent = i;
      for (const p of queries.slice(i).flat()) left.add(p.repo);
      log(`CI read: ${queries.length - i} of ${queries.length} queries left for the next job (time is up)`);
      break;
    }
    let answers: Answer[];
    try {
      answers = await perAlias(q, parts.map((p) => p.field));
    } catch (e) {
      for (const p of parts) addError(failed, p.repo, e instanceof Error ? e.message : String(e));
      continue;
    }
    parts.forEach((p, k) => {
      const a = answers[k]!;
      if ("error" in a) { addError(failed, p.repo, a.error); return; }
      const parsed = parseChecks(p.repo, (a.node ?? {}) as Parameters<typeof parseChecks>[1]);
      read.set(p.repo, [...(read.get(p.repo) ?? []), ...parsed]);
      // A PR GitHub gave no node for (null, or the repository itself null) has no reading: its repo's pass says so.
      const got = new Set(parsed.map((c) => c.number));
      const missing = p.numbers.filter((n) => !got.has(n));
      if (missing.length) {
        const error = `GitHub returned no pull request for ${missing.map((n) => `#${n}`).join(", ")} in the checks query`;
        addError(failed, p.repo, error);
      }
    });
  }
  // The parts of a repo that did read are kept when another part of it failed. Stored together: each saveChecks takes the write
  // lock once, for up to SAVE_CHECKS_ROWS PRs of any repos; only the rows of a batch that failed are lost.
  const rows = [...read.values()].flat();
  const saved = new Map<string, PrChecks[]>();
  for (let i = 0; i < rows.length; i += SAVE_CHECKS_ROWS) {
    const part = rows.slice(i, i + SAVE_CHECKS_ROWS);
    try {
      await saveChecks(db, part);
      for (const r of part) saved.set(r.repo, [...(saved.get(r.repo) ?? []), r]);
    } catch (e) {
      for (const r of part) failed.set(r.repo, e instanceof Error ? e.message : String(e));
    }
  }
  const out: CiReadPass[] = [];
  const leftOf = (repo: string): { left?: true } => (left.has(repo) ? { left: true } : {});
  for (const [repo, error] of failed) {
    log(`CI read: ${repo}: ${error}`);
    if (!saved.has(repo)) out.push({ repo, read: 0, error, ...leftOf(repo) });
  }
  for (const repo of left) if (!saved.has(repo) && !failed.has(repo)) out.push({ repo, read: 0, left: true });
  const marks = saved.size ? await loadUnknownMarks(db) : new Map();
  for (const [repo, checks] of saved) {
    // A repo with a failed part keeps its error in the pass, beside the count of the PRs it did read.
    const partError = failed.get(repo);
    try {
      const before = due.get(repo) ?? [];
      await emitMergeable(db, before, checks);
      const unknown = await noteUnknown(db, repo, checks, now, marks);
      if (rest && unknown.length) {
        const asked = await requestUnknown(db, repo, unknown, rest, log);
        if (asked.answered.length) {
          const again = await refreshChecks(db, q, repo, asked.answered, log);
          await emitMergeable(db, before, again);
          await noteUnknown(db, repo, again, now);
        }
        const at = new Date().toISOString();
        if (asked.stuck.length) await emit(db, ...asked.stuck.map((s): ItemEvent => ({ item: { repo, number: s.number }, at, key: `mergeable-stuck:${s.head}`, kind: "mergeable-changed", mergeable: "unknown" })));
      }
      out.push({ repo, read: checks.length, ...(partError !== undefined ? { error: partError } : {}), ...leftOf(repo) });
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      log(`CI read: ${repo}: ${error}`);
      out.push({ repo, read: checks.length, error: partError !== undefined ? `${partError}; ${error}` : error, ...leftOf(repo) });
    }
  }
  const stored = [...saved.values()].reduce((n, c) => n + c.length, 0);
  log(`CI read: ${stored} PRs of ${saved.size} repos in ${sent} queries${failed.size ? `, ${failed.size} repos failed (in whole or in part)` : ""}`);
  return out;
}

/**
 * `mergeable-changed` for a PR whose mergeable state GitHub now reports as known at the head the mirror has, where the stored
 * one was not: the checks event of the same reading is keyed by the checks alone, so it does not carry the change.
 */
async function emitMergeable(db: Db, before: readonly CiReadRow[], read: readonly { number: number; head_oid: string; mergeable: string | null }[]): Promise<void> {
  const was = new Map(before.map((r) => [r.number, r]));
  const at = new Date().toISOString();
  const events: ItemEvent[] = [];
  for (const r of read) {
    const b = was.get(r.number);
    if (!b || !knownMergeable(r.mergeable) || b.head !== r.head_oid) continue;
    if (b.checksHead === r.head_oid && b.mergeable === r.mergeable) continue;
    const mergeable = r.mergeable === "MERGEABLE" ? "mergeable" : "conflicting";
    events.push({ item: { repo: b.repo, number: b.number }, at, key: `mergeable:${r.mergeable}:${r.head_oid}`, kind: "mergeable-changed", mergeable });
  }
  if (events.length) await emit(db, ...events);
}
