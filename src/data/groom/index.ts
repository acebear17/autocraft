// The grooming of AutoCraft's own open issues (src/groom): the mirror rows it reads (open issues, merged pull requests) and its
// own tables, groom_refs (one row per issue and reference that landed on the default branch) and
// groom_marks (per repo: when its timelines were last read, and the merges its last run saw).
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";

export type GroomVerdictName = "done" | "partly" | "not-done";
export type GroomActed = "none" | "commented" | "closed";
export type GroomEvidence = { path: string; line: number; change: string };

/** One reference of an issue as stored. */
export type GroomRef = {
  repo: string; number: number; key: string; refAt: string | null; title: string; foundAt: string;
  checkedAt: string | null; verdict: GroomVerdictName | null; evidence: GroomEvidence[]; missing: string[]; model: string | null;
  failures: number; acted: GroomActed; commentUrl: string | null;
};

/** An open issue of the repo, as the grooming reads it. */
export type GroomIssue = { number: number; author: string | null; createdAt: string | null; title: string; body: string; labels: string[] };
/** A pull request merged into the repo's default branch, with what it names. */
export type MergedPr = { number: number; mergedAt: string; title: string | null; closingIssues: string | null; textRefs: string | null; body: string | null };

/** The states of an item_state row that make the grooming leave the issue to the item core. */
const HELD_STATES = ["working", "waiting", "asking", "parked"];

const parse = <T,>(s: string | null, dflt: T): T => { try { return s === null ? dflt : JSON.parse(s) as T; } catch { return dflt; } };
/** A mirror row's labels: the names of its stored JSON list. */
const labelsOf = (s: string | null): string[] => { const v = parse<unknown>(s, []); return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []; };

/**
 * The repo's open issues, and the numbers among them the item core is working on or a person parked (an item_state row that is
 * not idle and not ended): the grooming leaves those to the core.
 */
export async function loadGroomIssues(db: Db, repo: string): Promise<{ issues: GroomIssue[]; held: Set<number> }> {
  const q = queryDb(db);
  const [rows, held] = await db.together(() => Promise.all([
    q.all(q.k.selectFrom("items").select(["number", "author", "created_at", "title", "body", "labels"]).where("repo", "=", repo).where("kind", "=", "issue").where("state", "=", "OPEN")),
    q.all(q.k.selectFrom("item_state").select("number").where("repo", "=", repo).where("kind", "=", "issue").where(kx.inList(db, "state", HELD_STATES))),
  ]));
  return {
    issues: rows.map((r) => ({ number: Number(r.number), author: r.author, createdAt: r.created_at, title: r.title ?? "", body: r.body ?? "", labels: labelsOf(r.labels) })),
    held: new Set(held.map((r) => Number(r.number))),
  };
}

/** The repo's pull requests merged into `branch` at or after `since`; title and body only where `text_refs` is not stored. */
export async function loadMergedPrs(db: Db, repo: string, branch: string, since: string): Promise<MergedPr[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("items")
    .select((eb) => ["number", "merged_at", "title", "closing_issues", "text_refs", eb.case().when("text_refs", "is", null).then(eb.ref("body")).end().as("body")])
    .where("repo", "=", repo).where("kind", "=", "pr").where("state", "=", "MERGED").where("base_ref", "=", branch).where("merged_at", ">=", since));
  return rows.flatMap((r) => (r.merged_at ? [{ number: Number(r.number), mergedAt: r.merged_at, title: r.title, closingIssues: r.closing_issues, textRefs: r.text_refs, body: r.body ?? null }] : []));
}

/** Whether the item core is working on the issue or a person parked it now (see loadGroomIssues). */
export async function isGroomHeld(db: Db, repo: string, number: number): Promise<boolean> {
  const q = queryDb(db);
  return !!await q.get(q.k.selectFrom("item_state").select("number").where("repo", "=", repo).where("number", "=", number).where("kind", "=", "issue").where(kx.inList(db, "state", HELD_STATES)).limit(1));
}

/** The pull requests merged into `branch`: the latest merge time (null: none) and how many there are. */
export async function loadMergeState(db: Db, repo: string, branch: string): Promise<{ latest: string | null; count: number }> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("items").select((eb) => [eb.fn.max("merged_at").as("at"), eb.fn.countAll().as("n")])
    .where("repo", "=", repo).where("kind", "=", "pr").where("state", "=", "MERGED").where("base_ref", "=", branch));
  return { latest: (r?.at as string | null | undefined) ?? null, count: Number(r?.n ?? 0) };
}

/**
 * Settles the due references of issues that are no longer open (closed by someone, or no longer in the mirror as open): they are
 * marked checked with no verdict, so a reopened issue is not judged again on the same references.
 */
export async function settleGoneRefs(db: Db, repo: string, numbers: readonly number[], at: string): Promise<void> {
  if (!numbers.length) return;
  const q = queryDb(db);
  await db.write(async () => {
    for (const part of kx.chunks(numbers)) {
      await q.run(q.k.updateTable("main.groom_refs").set({ checked_at: at }).where("repo", "=", repo).where("checked_at", "is", null).where(kx.inList(db, "number", part, "bigint")));
    }
  });
}

/** The default branch the mirror knows for the repo, or null. */
export async function loadDefaultBranch(db: Db, repo: string): Promise<string | null> {
  const q = queryDb(db);
  return (await q.get(q.k.selectFrom("repos").select("default_branch").where("name", "=", repo)))?.default_branch ?? null;
}

type Raw = {
  repo: string; number: number | string; ref_key: string; ref_at: string | null; title: string | null; found_at: string; checked_at: string | null; verdict: string | null;
  evidence: string | null; missing: string | null; model: string | null; failures: number | string; acted: string; comment_url: string | null;
};
const refOf = (r: Raw): GroomRef => ({
  repo: r.repo, number: Number(r.number), key: r.ref_key, refAt: r.ref_at, title: r.title ?? "", foundAt: r.found_at, checkedAt: r.checked_at,
  verdict: r.verdict as GroomVerdictName | null, evidence: parse<GroomEvidence[]>(r.evidence, []), missing: parse<string[]>(r.missing, []), model: r.model,
  failures: Number(r.failures ?? 0), acted: (r.acted || "none") as GroomActed, commentUrl: r.comment_url,
});

/** The stored references of the repo's issues (of `numbers` when given), in key order per issue. */
export async function loadGroomRefs(db: Db, repo: string, numbers?: readonly number[]): Promise<GroomRef[]> {
  if (numbers && !numbers.length) return [];
  const q = queryDb(db);
  const base = q.k.selectFrom("groom_refs").selectAll().where("repo", "=", repo);
  const out: GroomRef[] = [];
  for (const part of numbers ? kx.chunks(numbers) : [null]) {
    const rows = await q.all(part ? base.where(kx.inList(db, "number", part, "bigint")) : base);
    out.push(...rows.map((r) => refOf(r as Raw)));
  }
  return out.sort((a, b) => a.number - b.number || a.key.localeCompare(b.key));
}

/** Stores new references (due for a check); a reference already stored for the issue is left as it is. */
export async function addGroomRefs(db: Db, rows: readonly { repo: string; number: number; key: string; refAt: string | null; title: string; foundAt: string }[]): Promise<void> {
  if (!rows.length) return;
  const q = queryDb(db);
  await db.write(async () => {
    for (const part of kx.batches(rows)) {
      await q.run(q.k.insertInto("main.groom_refs").values(part.map((r) => ({ repo: r.repo, number: r.number, ref_key: r.key, ref_at: r.refAt, title: r.title, found_at: r.foundAt })))
        .onConflict((oc) => oc.columns(["repo", "number", "ref_key"]).doNothing()));
    }
  });
}

/** Records a check's verdict on the issue's references `keys`. */
export async function saveGroomCheck(db: Db, repo: string, number: number, keys: readonly string[], c: { verdict: GroomVerdictName; evidence: GroomEvidence[]; missing: string[]; model: string | null; at: string }): Promise<void> {
  if (!keys.length) return;
  const q = queryDb(db);
  await db.write(() => q.run(q.k.updateTable("main.groom_refs")
    .set({ checked_at: c.at, verdict: c.verdict, evidence: JSON.stringify(c.evidence), missing: JSON.stringify(c.missing), model: c.model, failures: 0 })
    .where("repo", "=", repo).where("number", "=", number).where(kx.inList(db, "ref_key", keys))));
}

/** Counts a check of the issue's references `keys` that got no valid answer. */
export async function addGroomFailure(db: Db, repo: string, number: number, keys: readonly string[]): Promise<void> {
  if (!keys.length) return;
  const q = queryDb(db);
  await db.write(() => q.run(q.k.updateTable("main.groom_refs").set((eb) => ({ failures: eb("failures", "+", 1) }))
    .where("repo", "=", repo).where("number", "=", number).where(kx.inList(db, "ref_key", keys))));
}

/** Records what was written on GitHub for the issue's references `keys`. */
export async function saveGroomActed(db: Db, repo: string, number: number, keys: readonly string[], acted: GroomActed, commentUrl?: string | null): Promise<void> {
  if (!keys.length) return;
  const q = queryDb(db);
  await db.write(() => q.run(q.k.updateTable("main.groom_refs").set({ acted, ...(commentUrl !== undefined && { comment_url: commentUrl }) })
    .where("repo", "=", repo).where("number", "=", number).where(kx.inList(db, "ref_key", keys))));
}

/** Per repo: when its timelines were last read (null: never), and the latest merge into its default branch and the number of merges its last run saw. */
export type GroomMark = { sweptAt: string | null; mergedSeen: string | null; mergedCount: number | null };

/** The marks of every repo that has them, by repo. */
export async function loadGroomMarks(db: Db): Promise<Map<string, GroomMark>> {
  const q = queryDb(db);
  return new Map((await q.all(q.k.selectFrom("groom_marks").select(["repo", "swept_at", "merged_seen", "merged_count"]))).map((r) => [r.repo, { sweptAt: r.swept_at, mergedSeen: r.merged_seen, mergedCount: r.merged_count === null ? null : Number(r.merged_count) }]));
}

/** Moves the repo's marks: a field left out keeps its value. */
export async function saveGroomMark(db: Db, repo: string, m: Partial<GroomMark>): Promise<void> {
  const q = queryDb(db);
  const set = { ...(m.sweptAt !== undefined && { swept_at: m.sweptAt }), ...(m.mergedSeen !== undefined && { merged_seen: m.mergedSeen }), ...(m.mergedCount !== undefined && { merged_count: m.mergedCount }) };
  if (!Object.keys(set).length) return;
  await db.write(() => q.run(q.k.insertInto("main.groom_marks").values({ repo, ...set }).onConflict((oc) => oc.column("repo").doUpdateSet(set))));
}

/**
 * Repos among `repos` with merges their mark does not cover: a pull request merged into their default branch after their mark's
 * `merged_seen`, or a different number of such pull requests than the mark's `merged_count` (a merge the mirror synced late, with a
 * merge time older than `merged_seen`, changes the count). Without a mark, any merge.
 */
export async function loadReposWithNewMerges(db: Db, repos: readonly string[], marks: ReadonlyMap<string, GroomMark>): Promise<Set<string>> {
  if (!repos.length) return new Set();
  return newMergesOf(repos, marks, await queryDb(db).all(mergesQuery(db, repos)));
}

/** Per repo of `repos`: the latest merge into its default branch and how many there are; a repo without one has no row. */
const mergesQuery = (db: Db, repos: readonly string[]) =>
  queryDb(db).k.selectFrom("items as i").innerJoin("repos as r", "r.name", "i.repo").select((eb) => ["i.repo as repo", eb.fn.max("i.merged_at").as("at"), eb.fn.countAll().as("n")])
    .where(kx.inList(db, "i.repo", [...repos])).where("i.kind", "=", "pr").where("i.state", "=", "MERGED").whereRef("i.base_ref", "=", "r.default_branch").groupBy("i.repo");

function newMergesOf(repos: readonly string[], marks: ReadonlyMap<string, GroomMark>, rows: readonly { repo: string; at: unknown; n: unknown }[]): Set<string> {
  const by = new Map(rows.map((r) => [r.repo, r]));
  const out = new Set<string>();
  for (const repo of repos) {
    const mark = marks.get(repo), r = by.get(repo);
    const n = Number(r?.n ?? 0);
    if (n !== (mark?.mergedCount ?? 0) || ((r?.at as string | null | undefined) ?? "") > (mark?.mergedSeen ?? "")) out.add(repo);
  }
  return out;
}

/**
 * Repos with a stored reference not checked yet whose failures are below `maxFailures`, leaving out references of issues the item
 * core holds (see loadGroomIssues): the grooming does not check those, so they must not keep the repo due. One statement.
 */
export async function loadReposWithDueRefs(db: Db, maxFailures: number): Promise<Set<string>> {
  return new Set((await queryDb(db).all(dueRefsQuery(db, maxFailures))).map((r) => r.repo));
}

const dueRefsQuery = (db: Db, maxFailures: number) =>
  queryDb(db).k.selectFrom("groom_refs as g").select("g.repo").distinct().where("g.checked_at", "is", null).where("g.failures", "<", maxFailures)
    .where((eb) => eb.not(eb.exists(eb.selectFrom("item_state as s").select(eb.lit(1).as("one")).whereRef("s.repo", "=", "g.repo").whereRef("s.number", "=", "g.number")
      .where("s.kind", "=", "issue").where(kx.inList(db, "s.state", HELD_STATES)))));

/**
 * What the planner's groom lane decides on, in one wave: the marks of every repo, the repos among `repos` with merges their mark
 * does not cover (loadReposWithNewMerges) and the repos with references due (loadReposWithDueRefs).
 */
export async function loadGroomDue(db: Db, repos: readonly string[], maxFailures: number): Promise<{ marks: Map<string, GroomMark>; merged: Set<string>; due: Set<string> }> {
  const q = queryDb(db);
  const [marks, merges, due] = await db.together(() => Promise.all([loadGroomMarks(db), repos.length ? q.all(mergesQuery(db, repos)) : Promise.resolve([]), q.all(dueRefsQuery(db, maxFailures))]));
  return { marks, merged: newMergesOf(repos, marks, merges), due: new Set(due.map((r) => r.repo)) };
}
