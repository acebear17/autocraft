// Checks, review gates and diff facts (M01 mirror-a).
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import type { KeySource } from "../keys.ts";
import { keepKnownMergeableExpr } from "./fragments.ts";
import { joinKeys, keyChunks, refKey, splitKey, type AnyQ } from "./shared.ts";
import type { DiffFactsKey, DiffFactsRow, Gate, GateRead, PrChecksRow, PrChecksView, RefKey, RepoCiSignals } from "./types.ts";

const CHECK_COLUMNS = kx.cols("pr_checks", "pc");

/** The stored checks row of each PR. With `checksOnlyIfNotGreen` the check list is read only where `overall` is "failure" or "pending", where optional checks can change the reading (null elsewhere). */
export async function loadChecks(db: Db, keys: KeySource, o?: { checksOnlyIfNotGreen?: boolean }): Promise<Map<RefKey, PrChecksView>> {
  const q = queryDb(db);
  const parts = await Promise.all(keyChunks(keys).map((k) => q.all(checksQuery(db, k, o), { label: "mirror.loadChecks" })));
  const out = new Map<RefKey, PrChecksView>();
  for (const rows of parts) checksFrom(rows, out);
  return out;
}

/** loadChecks' statement for one chunk of keys. */
export function checksQuery(db: Db, keys: KeySource, o?: { checksOnlyIfNotGreen?: boolean }): AnyQ {
  const cols = (CHECK_COLUMNS as readonly string[]).filter((c) => c !== "pc.checks");
  return (joinKeys(db, queryDb(db).k.selectFrom("pr_checks as pc"), keys, "pc") as AnyQ).select((eb: kx.AnyEb) => [
    ...cols.map((c) => eb.ref(c).as(c.slice(3))),
    (o?.checksOnlyIfNotGreen ? eb.case().when("pc.overall", "in", ["failure", "pending"]).then(eb.ref("pc.checks")).end() : eb.ref("pc.checks")).as("checks"),
  ] as never);
}

/** Adds the rows of checksQuery to `out`, by ref. */
export function checksFrom(rows: readonly unknown[], out = new Map<RefKey, PrChecksView>()): Map<RefKey, PrChecksView> {
  for (const r of rows as PrChecksView[]) out.set(refKey(r.repo, Number(r.number)), r);
  return out;
}

/** Rows `saveChecks` writes in one statement: callers flush their pending rows at this count. */
export const SAVE_CHECKS_ROWS = kx.BATCH_ROWS;

/** Batched upsert, one `db.write`; a known `mergeable` at the same head survives UNKNOWN, and a stored `ci_started_at` a row without one. The follow-up (`recordRuns`) stays a call of its own module. A PR given twice keeps its last row. */
export async function saveChecks(db: Db, rows: PrChecksRow[], at: string): Promise<void> {
  const last = [...new Map(rows.map((r) => [refKey(r.repo, r.number), r])).values()];
  if (!last.length) return;
  const q = queryDb(db);
  await db.write(async () => {
    for (const part of kx.batches(last)) {
      await q.run(q.k.insertInto("pr_checks").values(part.map((r) => ({
        repo: r.repo, number: r.number, head_oid: r.head_oid, state: r.state, is_draft: r.is_draft, overall: r.overall, checks: r.checks,
        mergeable: r.mergeable, merge_state: r.merge_state ?? null, maintainer_can_modify: r.maintainer_can_modify, fetched_at: at, ci_started_at: r.ci_started_at ?? null,
      }))).onConflict((oc) => oc.columns(["repo", "number"]).doUpdateSet((eb) => ({
        ...kx.excluded(["head_oid", "state", "is_draft", "overall", "checks", "merge_state", "maintainer_can_modify", "fetched_at"])(eb),
        mergeable: keepKnownMergeableExpr(eb, "pr_checks"),
        ci_started_at: eb.fn.coalesce("excluded.ci_started_at", "pr_checks.ci_started_at"),
      }))));
    }
  });
}

/**
 * Records that the failed runs at `head` were rerun at `at`, on the PR's stored checks row while it is at that head (a row at
 * another head reads differently at the next read anyway). The next read compares it with the time of the read before it
 * (src/github/pr-checks.ts saveChecks). Inside the caller's write.
 */
export async function markChecksRerun(db: Db, item: { repo: string; number: number }, head: string, at: string): Promise<void> {
  const q = queryDb(db);
  await q.run(q.k.updateTable("pr_checks").set({ rerun_at: at }).where("repo", "=", item.repo).where("number", "=", item.number).where("head_oid", "=", head));
}

/** Rows of a repo's most recent PR checks that tell whether it has CI. */
const NO_CI_SAMPLE = 20;

/** Whether a repo's checks are known (some row exists) and whether it has no CI (none of its latest 20 rows reported a check); a repo asked for with no rows is neither. */
export async function loadRepoCiSignals(db: Db, repos?: string[]): Promise<Map<string, RepoCiSignals>> {
  const out = new Map<string, RepoCiSignals>();
  if (repos && !repos.length) return out;
  const q = queryDb(db);
  // A named repo's newest rows through the index pr_checks_repo_fetched, one statement per repo (one wave inside `together`):
  // the repo's other PRs are not read.
  const parts = repos
    ? await Promise.all(repos.map((repo) => q.all(repoCiSignalsQuery(db, repo), { label: "mirror.loadRepoCiSignals" })))
    : [await q.all(signalsOf(db, (q.k.selectFrom((eb) => eb.selectFrom("pr_checks").select(["repo", "overall", (e) => e.fn.agg<number>("row_number", []).over((o) => o.partitionBy("repo").orderBy("fetched_at", "desc")).as("n")]).as("r"))
      .selectAll() as AnyQ).where("r.n", "<=", NO_CI_SAMPLE)), { label: "mirror.loadRepoCiSignals" })];
  return repoCiSignalsFrom(parts.flat(), repos ?? [], out);
}

const signalsOf = (db: Db, c: AnyQ) => (queryDb(db).k.selectFrom(c.as("c") as never) as AnyQ).select((eb: kx.AnyEb) => ["c.repo", eb.fn.countAll<number>().as("rows"),
  eb.fn.sum<number>(eb.case().when(eb.or([eb("c.overall", "is", null), eb("c.overall", "=", "none")])).then(eb.lit(0)).else(eb.lit(1)).end()).as("reported")]).groupBy("c.repo");

/** One named repo's signal (loadRepoCiSignals' statement per repo). */
export const repoCiSignalsQuery = (db: Db, repo: string): AnyQ =>
  signalsOf(db, queryDb(db).k.selectFrom("pr_checks").select(["repo", "overall"]).where("repo", "=", repo).orderBy("fetched_at", "desc").limit(NO_CI_SAMPLE) as AnyQ);

/** The signals of repoCiSignalsQuery's rows; each of `repos` with no row is unknown. */
export function repoCiSignalsFrom(rows: readonly unknown[], repos: readonly string[], out = new Map<string, RepoCiSignals>()): Map<string, RepoCiSignals> {
  for (const r of rows as { repo: string; rows: number; reported: number }[]) out.set(r.repo, { known: true, noCi: Number(r.reported) === 0 });
  for (const repo of repos) if (!out.has(repo)) out.set(repo, { known: false, noCi: false });
  return out;
}

/** Check names seen on the latest 40 PR rows and 10 main heads of each repo, sorted; a list that is not an array names nothing. Two statements in one wave. */
export async function loadCheckSamples(db: Db, repos: string[]): Promise<Map<string, { pr: string[]; main: string[] }>> {
  const out = new Map(repos.map((repo) => [repo, { pr: [] as string[], main: [] as string[] }]));
  if (!repos.length) return out;
  const q = queryDb(db);
  const named = (rows: AnyQ, newest: number) => {
    const name = kx.jsonEachField(db, "c.checks", "name", "e");
    const each = (q.k.selectFrom(rows.as("c") as never) as AnyQ).crossJoin(name.from).select(["c.repo", name.value.as("name")]).where("c.n", "<=", newest);
    return (q.k.selectFrom(each.as("x") as never) as AnyQ).select(["x.repo", "x.name"]).distinct().where("x.name", "is not", null).where("x.name", "<>", "");
  };
  const [pr, main] = await Promise.all([
    q.all(named(q.k.selectFrom("pr_checks").select(["repo", "checks", (e) => e.fn.agg<number>("row_number", []).over((o) => o.partitionBy("repo").orderBy("fetched_at", "desc")).as("n")]).where(kx.inList(db, "repo", repos)), 40), { label: "mirror.loadCheckSamples" }),
    q.all(named(q.k.selectFrom("main_ci").select(["repo", "checks", (e) => e.fn.agg<number>("row_number", []).over((o) => o.partitionBy("repo").orderBy("updated_at", "desc")).as("n")]).where(kx.inList(db, "repo", repos)), 10), { label: "mirror.loadCheckSamples" }),
  ]) as { repo: string; name: string }[][];
  for (const r of pr!) out.get(r.repo)!.pr.push(String(r.name));
  for (const r of main!) out.get(r.repo)!.main.push(String(r.name));
  for (const s of out.values()) { s.pr.sort(); s.main.sort(); }
  return out;
}

const headRows = (heads: readonly DiffFactsKey[]) => heads.map((h) => [splitKey(h.ref).repo, splitKey(h.ref).number, h.head] as const);
const headIn = (db: Db, t: string, heads: readonly DiffFactsKey[]) => kx.tupleIn(db, [`${t}.repo`, `${t}.number`, `${t}.head_oid`], headRows(heads), ["text", "bigint", "text"]);
const isHeads = (x: DiffFactsKey[] | KeySource): x is DiffFactsKey[] => Array.isArray(x) && (x.length === 0 || "head" in x[0]!);
const factKey = (r: { repo: string; number: number; head_oid: string }) => `${refKey(r.repo, r.number)}@${r.head_oid}`;
const FACT_COLUMNS = ["repo", "number", "head_oid", "reasons", "lines", "pending", "last_read"] as const;

/** Diff facts keyed "ref@head": the given heads, or every head stored for the keyed items. */
export async function loadDiffFacts(db: Db, heads: DiffFactsKey[] | KeySource): Promise<Map<string, DiffFactsRow>> {
  const q = queryDb(db);
  const out = new Map<string, DiffFactsRow>();
  const queries = isHeads(heads)
    ? kx.chunks(heads).map((c) => q.all(q.k.selectFrom("diff_facts as x").select(FACT_COLUMNS.map((f) => `x.${f}`) as never).where(headIn(db, "x", c)), { label: "mirror.loadDiffFacts" }))
    : keyChunks(heads as KeySource).map((k) => q.all((joinKeys(db, q.k.selectFrom("diff_facts as x"), k, "x") as AnyQ).select(FACT_COLUMNS.map((f) => `x.${f}`) as never), { label: "mirror.loadDiffFacts" }));
  for (const rows of await Promise.all(queries)) for (const r of rows as DiffFactsRow[]) out.set(factKey(r), r);
  return out;
}

/** Every diff-facts row, for the rebuild only. Marked `alone`. */
export async function loadAllDiffFacts(db: Db): Promise<Map<string, DiffFactsRow>> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("diff_facts").select(FACT_COLUMNS), { alone: true, label: "mirror.loadAllDiffFacts" });
  return new Map(rows.map((r) => [factKey(r), r]));
}

/** Batched upsert of diff facts: "upsert-if-changed" writes a row only when a fact differs, "insert-ignore" leaves a stored row alone. A head given twice keeps its last row. */
export async function saveDiffFacts(db: Db, rows: DiffFactsRow[], mode: "upsert-if-changed" | "insert-ignore"): Promise<void> {
  const last = [...new Map(rows.map((r) => [factKey(r), r])).values()];
  if (!last.length) return;
  const q = queryDb(db);
  await db.write(async () => {
    for (const part of kx.batches(last)) {
      const ins = q.k.insertInto("diff_facts").values(part.map((r) => ({ repo: r.repo, number: r.number, head_oid: r.head_oid, reasons: r.reasons, lines: r.lines, pending: r.pending, last_read: r.last_read })));
      await q.run(mode === "insert-ignore" ? ins.onConflict((oc) => oc.columns(["repo", "number", "head_oid"]).doNothing())
        : ins.onConflict((oc) => oc.columns(["repo", "number", "head_oid"]).doUpdateSet(kx.excluded(["reasons", "lines", "pending", "last_read"]))
          .where((eb) => eb.or(["reasons", "lines", "pending", "last_read"].map((c) => eb(`diff_facts.${c}` as "diff_facts.lines", "is distinct from", eb.ref(`excluded.${c}` as "excluded.lines")))))));
    }
  });
}

/**
 * Compare-and-set: each row is written only while the stored row still holds `was` (every fact compared with IS NOT DISTINCT FROM). A row with
 * `was` null is inserted when absent. Returns the rows written.
 */
export async function setDiffFactsIf(db: Db, rows: { key: DiffFactsKey; was: DiffFactsRow | null; to: DiffFactsRow }[]): Promise<number> {
  if (!rows.length) return 0;
  const q = queryDb(db);
  return await db.write(async () => {
    let changed = 0;
    const fresh = rows.filter((r) => !r.was).map((r) => r.to);
    for (const part of kx.batches(fresh)) {
      changed += (await q.run(q.k.insertInto("diff_facts").values(part.map((r) => ({ repo: r.repo, number: r.number, head_oid: r.head_oid, reasons: r.reasons, lines: r.lines, pending: r.pending, last_read: r.last_read })))
        .onConflict((oc) => oc.columns(["repo", "number", "head_oid"]).doNothing()))).changes;
    }
    const guarded = rows.filter((r) => r.was).map((r) => ({
      repo: r.to.repo, number: r.to.number, head_oid: r.to.head_oid, reasons: r.to.reasons, lines: r.to.lines, pending: r.to.pending, last_read: r.to.last_read,
      w_reasons: r.was!.reasons, w_lines: r.was!.lines, w_pending: r.was!.pending, w_last_read: r.was!.last_read,
    }));
    for (const part of kx.chunks(guarded)) {
      const v = kx.valuesTable(db, part, { repo: "text", number: "bigint", head_oid: "text", reasons: "text", lines: "bigint", pending: "bigint", last_read: "bigint", w_reasons: "text", w_lines: "bigint", w_pending: "bigint", w_last_read: "bigint" }, "v");
      changed += (await q.run((q.k.updateTable("diff_facts") as any).from(v)
        .set((eb: kx.AnyEb) => ({ reasons: eb.ref("v.reasons"), lines: eb.ref("v.lines"), pending: eb.ref("v.pending"), last_read: eb.ref("v.last_read") }))
        .where((eb: kx.AnyEb) => eb.and([
          eb("diff_facts.repo", "=", eb.ref("v.repo")), eb("diff_facts.number", "=", eb.ref("v.number")), eb("diff_facts.head_oid", "=", eb.ref("v.head_oid")),
          eb("diff_facts.reasons", "is not distinct from", eb.ref("v.w_reasons")), eb("diff_facts.lines", "is not distinct from", eb.ref("v.w_lines")),
          eb("diff_facts.pending", "is not distinct from", eb.ref("v.w_pending")), eb("diff_facts.last_read", "is not distinct from", eb.ref("v.w_last_read")),
        ])))).changes;
    }
    return changed;
  });
}

/** Batched update of the read time (a number, as stored). */
export async function markDiffRead(db: Db, heads: DiffFactsKey[], at: number): Promise<void> {
  if (!heads.length) return;
  const q = queryDb(db);
  await db.write(async () => { for (const c of kx.chunks(heads)) await q.run(q.k.updateTable("diff_facts").set({ last_read: at }).where(headIn(db, "diff_facts", c))); });
}

/** Batched delete. */
export async function removeDiffFacts(db: Db, heads: DiffFactsKey[]): Promise<void> {
  if (!heads.length) return;
  const q = queryDb(db);
  await db.write(async () => { for (const c of kx.chunks(heads)) await q.run(q.k.deleteFrom("diff_facts").where(headIn(db, "diff_facts", c))); });
}

/** The stored readings of each PR's writer reviews (src/merge/changes-requested.ts), from the mirror's sync or a live read. */
export async function loadGates(db: Db, keys: KeySource): Promise<Map<RefKey, Gate>> {
  const q = queryDb(db);
  const out = new Map<RefKey, Gate>();
  const parts = await Promise.all(keyChunks(keys).map((k) => q.all(gatesQuery(db, k), { label: "mirror.loadGates" })));
  for (const rows of parts) gatesFrom(rows, out);
  return out;
}

/** loadGates' statement for one chunk of keys. */
export const gatesQuery = (db: Db, keys: KeySource): AnyQ => (joinKeys(db, queryDb(db).k.selectFrom("review_gates as g"), keys, "g") as AnyQ).select(GATE_COLUMNS.map((c) => `g.${c}`) as never);

/** Adds the rows of gatesQuery to `out`, by ref. */
export function gatesFrom(rows: readonly unknown[], out = new Map<RefKey, Gate>()): Map<RefKey, Gate> {
  for (const r of rows as Gate[]) out.set(refKey(r.repo, Number(r.number)), r);
  return out;
}
const GATE_COLUMNS = ["repo", "number", "blocked", "by_login", "reviews", "read_at", "failures", "failed_at"] as const;

/**
 * Stores readings of PRs' writer reviews. A reading older than the stored one leaves it as it is; a newer one replaces it and
 * resets the failed reads. A newer reading of the same opinions with no failed reads to reset writes nothing.
 */
export async function saveGates(db: Db, rows: GateRead[]): Promise<void> {
  const last = [...new Map(rows.map((r) => [refKey(r.repo, r.number), r])).values()];
  if (!last.length) return;
  await db.write(async () => { await upsertGates(db, last); });
}

/** Whether saveGates replaces the stored reading `stored` with `read` (upsertGates' condition). */
export const gateReplaces = (stored: Gate | null | undefined, read: GateRead): boolean =>
  !stored || ((stored.read_at === null || (read.read_at !== null && stored.read_at <= read.read_at))
    && (stored.reviews === null || (read.reviews !== null && stored.reviews !== read.reviews) || Number(stored.failures ?? 0) > 0 || stored.failed_at !== null));

/** The upsert of saveGates for readings of distinct PRs; call inside a write. */
export async function upsertGates(db: Db, rows: readonly GateRead[]): Promise<void> {
  const q = queryDb(db);
  for (const part of kx.batches(rows)) {
    const w = q.k.insertInto("review_gates").values(part.map((r) => ({ repo: r.repo, number: r.number, blocked: r.blocked, by_login: r.by_login, reviews: r.reviews, read_at: r.read_at, failures: 0, failed_at: null })))
      .onConflict((oc) => oc.columns(["repo", "number"]).doUpdateSet(kx.excluded(["blocked", "by_login", "reviews", "read_at", "failures", "failed_at"]))
        .where((eb) => eb.and([
          eb.or([eb("review_gates.read_at", "is", null), eb("review_gates.read_at", "<=", eb.ref("excluded.read_at"))]),
          // Unchanged opinions with no failed reads to reset leave the row (and its read time) as it is.
          eb.or([eb("review_gates.reviews", "is", null), eb("review_gates.reviews", "<>", eb.ref("excluded.reviews")), eb("review_gates.failures", ">", 0), eb("review_gates.failed_at", "is not", null)]),
        ])));
    // Nothing reads its result: in a pipelined write it goes with the next message.
    if (q.defers()) await q.defer(w); else await q.run(w);
  }
}

/** Counts a failed live read of the PR's reviews at `at`; returns the failed reads in a row. */
export async function markGateFailures(db: Db, repo: string, number: number, at: string): Promise<number> {
  const q = queryDb(db);
  return await db.write(async () => {
    await q.run(q.k.insertInto("review_gates").values({ repo, number, failures: 1, failed_at: at })
      .onConflict((oc) => oc.columns(["repo", "number"]).doUpdateSet((eb) => ({ failures: eb("review_gates.failures", "+", 1), failed_at: eb.ref("excluded.failed_at") }))));
    const r = await q.get(q.k.selectFrom("review_gates").select("failures").where("repo", "=", repo).where("number", "=", number));
    return Number(r?.failures ?? 1);
  });
}
