// Main-branch CI heads (M02 mirror-b).
// reads: control.tracked_repos
import type { Compilable } from "kysely";
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import * as kx from "../../db/kx.ts";
import { retryRows } from "../../db/rows.ts";
import { hiddenRepos, trackedRepo } from "../control/fragments.ts";
import type { HiddenRepos, LatestMainHead, MainHead, MainHeadRow, MainHeadSummary } from "./types.ts";

/** Heads kept per repo. */
const KEEP_HEADS = 50;

const SUMMARY = ["m.repo", "m.head_sha", "m.branch", "m.state", "m.settled_state", "m.failing", "m.committed_at", "m.headline", "m.first_seen_at", "m.state_changed_at", "m.updated_at"] as const;

/** States in which a head's checks have ended. */
/** The states of a head whose checks ended with a result. */
export const SETTLED = ["red", "green", "optional"];

/**
 * Batched upsert keeping the state change time while the state is unchanged, and the last settled state (red, green or
 * optional) while a rerun of the head's checks runs, then a prune to the newest 50 heads of every repo
 * of the call; returns the state per "repo@sha". The caller classifies the state. One row per head in a statement (the later wins).
 * `reread`: heads that are no longer the tip, read again; each updates its stored row's readings (state, failing, checks, the
 * state change time and settled state as above) and nothing else: no new row, no prune, and updated_at stays as it was. One
 * write, sent in one round trip.
 */
export async function saveMainHeads(db: Db, heads: MainHead[], at: string, o: { reread?: boolean } = {}): Promise<Map<string, string>> {
  if (!heads.length) return new Map();
  const w = o.reread ? rereadWrite(db, heads, at) : tipsWrite(db, heads, at);
  const results = await retryRows(db, () => queryDb(db).batch(w.statements, { rows: true }));
  return w.stored(results.map((r) => r.rows));
}

/**
 * One default-branch poll's write (src/mainci/index.ts pollMainCi), sent in one round trip: the tips read (as saveMainHeads),
 * the older heads read again (as saveMainHeads `reread`) and, with `polledAt`, the poll's time in sync_state. Returns the state
 * of each head stored, keyed "repo@sha".
 */
export async function saveMainCiPoll(db: Db, o: { tips: MainHead[]; tipsAt: string; rereads: MainHead[]; rereadAt: string; polledAt?: string }): Promise<Map<string, string>> {
  const q = queryDb(db);
  const tips = tipsWrite(db, o.tips, o.tipsAt), rereads = rereadWrite(db, o.rereads, o.rereadAt);
  const polled = o.polledAt === undefined ? [] : [(q.k as any).insertInto("main.sync_state").values({ id: 1, main_ci_polled_at: o.polledAt }).onConflict((oc: any) => oc.column("id").doUpdateSet(kx.excluded(["main_ci_polled_at"])))];
  const statements = [...tips.statements, ...rereads.statements, ...polled];
  if (!statements.length) return new Map();
  const rows = (await retryRows(db, () => q.batch(statements, { rows: true }))).map((r) => r.rows);
  return new Map([...tips.stored(rows.slice(0, tips.statements.length)), ...rereads.stored(rows.slice(tips.statements.length, tips.statements.length + rereads.statements.length))]);
}

type HeadsWrite = { statements: Compilable<unknown>[]; stored: (rows: readonly (readonly unknown[])[]) => Map<string, string> };

/** The tips' upserts on their own rows, then the prune of their repos' oldest heads. */
function tipsWrite(db: Db, heads: readonly MainHead[], at: string): HeadsWrite {
  if (!heads.length) return { statements: [], stored: () => new Map() };
  const last = new Map(heads.map((h) => [`${h.repo}@${h.sha}`, h]));
  const q = queryDb(db);
  const upserts = kx.batches([...last.values()]).map((part) => q.k.insertInto("main.main_ci")
    .values(part.map((h) => ({ repo: h.repo, head_sha: h.sha, branch: h.branch, state: h.state, failing: h.failing, checks: h.checks, committed_at: h.committed_at, headline: h.headline, settled_state: SETTLED.includes(h.state) ? h.state : null, first_seen_at: at, state_changed_at: at, updated_at: at })))
    .onConflict((oc) => oc.columns(["repo", "head_sha"]).doUpdateSet((eb) => ({
      branch: eb.ref("excluded.branch"), state: eb.ref("excluded.state"), failing: eb.ref("excluded.failing"), checks: eb.ref("excluded.checks"),
      committed_at: eb.ref("excluded.committed_at"), headline: eb.ref("excluded.headline"), updated_at: eb.ref("excluded.updated_at"),
      state_changed_at: eb.case().when("main.main_ci.state", "=", eb.ref("excluded.state")).then(eb.ref("main.main_ci.state_changed_at")).else(eb.ref("excluded.updated_at")).end(),
      settled_state: eb.fn.coalesce("excluded.settled_state", "main.main_ci.settled_state"),
    }))));
  const ranked = q.k.selectFrom("main.main_ci as r")
    .select((eb) => ["r.repo", "r.head_sha", eb.fn.agg<number>("row_number").over((o) => o.partitionBy("r.repo")
      .orderBy(eb.fn.coalesce("r.committed_at", "r.first_seen_at"), "desc").orderBy("r.first_seen_at", "desc")).as("rn")])
    .where(kx.inList(db, "r.repo", [...new Set(heads.map((h) => h.repo))]));
  const prune = q.k.deleteFrom("main.main_ci").where((eb) => eb(eb.refTuple("main.main_ci.repo", "main.main_ci.head_sha"), "in",
    eb.selectFrom(ranked.as("t")).select(["t.repo", "t.head_sha"]).where("t.rn", ">", KEEP_HEADS) as any));
  return { statements: [...upserts, prune], stored: () => new Map([...last].map(([k, h]) => [k, h.state])) };
}

/**
 * Heads read again after the branch moved on: their own rows only, never a new one (a pruned head stays gone), and updated_at
 * unchanged, since it names the head the latest poll saw as the tip (loadLatestMainHeads). One UPDATE per slice of heads,
 * however many repos; a head counts as stored when its row was there.
 */
function rereadWrite(db: Db, heads: readonly MainHead[], at: string): HeadsWrite {
  if (!heads.length) return { statements: [], stored: () => new Map() };
  const last = new Map(heads.map((h) => [`${h.repo}@${h.sha}`, h]));
  const q = queryDb(db);
  const parts = kx.chunks([...last.values()]);
  const statements = parts.map((part) => {
    const v = kx.valuesTable(db, part.map((h) => ({ v_repo: h.repo, v_sha: h.sha, state: h.state, failing: h.failing, checks: h.checks })),
      // v_repo, not repo: the returned columns are named bare, which a column of v by the same name would make ambiguous (Postgres).
      { v_repo: "text", v_sha: "text", state: "text", failing: "text", checks: "text" }, "v");
    return q.k.updateTable("main.main_ci as m").from(v)
      .set((eb) => ({
        state: eb.ref("v.state").$castTo<string>(), failing: eb.ref("v.failing").$castTo<string>(), checks: eb.ref("v.checks").$castTo<string>(),
        state_changed_at: eb.case().when("m.state", "=", eb.ref("v.state")).then(eb.ref("m.state_changed_at")).else(at).end(),
        settled_state: eb.case().when("v.state", "in", SETTLED).then(eb.ref("v.state")).else(eb.ref("m.settled_state")).end(),
      }))
      .where((eb) => eb.and([eb("m.repo", "=", eb.ref("v.v_repo")), eb("m.head_sha", "=", eb.ref("v.v_sha"))]))
      .returning(["repo", "head_sha"]);
  });
  return {
    statements,
    stored: (rows) => {
      const done = new Set(rows.flat().map((r) => `${(r as { repo: string }).repo}@${(r as { head_sha: string }).head_sha}`));
      return new Map([...last].filter(([k]) => done.has(k)).map(([k, h]) => [k, h.state]));
    },
  };
}

/**
 * The stored heads of tracked repos whose checks were still running when last read and that were first seen at or after
 * `since`, the newest `perRepo` of each repo (by first seen, then sha): the heads a poll may read again (loadRecheckMainHeads
 * picks among them once the tips are known).
 */
export const runningMainHeadsQuery = (db: Db, since: string, perRepo: number) => {
  const q = queryDb(db);
  const ranked = q.k.selectFrom("main.main_ci as m").where((eb) => trackedRepo(eb, "m.repo")).where("m.state", "=", "running").where("m.first_seen_at", ">=", since)
    .select((eb) => ["m.repo", "m.head_sha", "m.branch", eb.fn.agg<number>("row_number").over((o) => o.partitionBy("m.repo").orderBy("m.first_seen_at", "desc").orderBy("m.head_sha", "desc")).as("rn")]);
  return q.k.selectFrom(ranked.as("r")).select(["r.repo", "r.head_sha", "r.branch"]).where("r.rn", "<=", perRepo).orderBy("r.repo").orderBy("r.rn");
};

/**
 * Picks the heads to read again among runningMainHeadsQuery's rows (newest first per repo): per repo of `tips`, those other than
 * the tip and not in `skip` (keyed `repo@sha`), the newest `perRepo`.
 */
export function recheckFrom(rows: readonly { repo: string; head_sha: string; branch: string }[], tips: readonly { repo: string; sha: string }[], perRepo: number, skip: ReadonlySet<string> = new Set()): { repo: string; head_sha: string; branch: string }[] {
  const tipOf = new Map(tips.map((t) => [t.repo, t.sha]));
  const taken = new Map<string, number>();
  return rows.filter((r) => {
    if (!tipOf.has(r.repo) || tipOf.get(r.repo) === r.head_sha || skip.has(`${r.repo}@${r.head_sha}`)) return false;
    const n = taken.get(r.repo) ?? 0;
    taken.set(r.repo, n + 1);
    return n < perRepo;
  });
}

/**
 * Stored heads to read again because their checks were still running when the branch moved on: per repo of `tips`, its heads
 * other than the tip just read whose state is `running` and that were first seen at or after `since`, the newest `perRepo` of them.
 * `skip` (keyed `repo@sha`): heads left out, which do not take one of the `perRepo` places.
 */
export async function loadRecheckMainHeads(db: Db, tips: { repo: string; sha: string }[], since: string, perRepo: number, skip: ReadonlySet<string> = new Set()): Promise<{ repo: string; head_sha: string; branch: string }[]> {
  if (!tips.length) return [];
  // Skipped heads rank too, and so may the tip, so the limit leaves room for as many of them as there are.
  return recheckFrom(await queryDb(db).all(runningMainHeadsQuery(db, since, perRepo + skip.size + 1), { label: "mirror.loadRecheckMainHeads" }), tips, perRepo, skip);
}

/** Every stored head (without its check list) of tracked repos, per repo; `repos` narrows it, `hiddenOk` is the viewer's repo filter. */
export async function loadMainCi(db: Db, o: { repos?: string[]; hiddenOk?: HiddenRepos } = {}): Promise<Map<string, MainHeadSummary[]>> {
  const out = new Map<string, MainHeadSummary[]>();
  if (o.repos && !o.repos.length) return out;
  const q = queryDb(db);
  return mainCiFrom(await q.all(mainCiQuery(db, o)), out);
}

/** loadMainCi's statement. */
export const mainCiQuery = (db: Db, o: { repos?: string[]; hiddenOk?: HiddenRepos } = {}) => queryDb(db).k.selectFrom("main.main_ci as m").select(SUMMARY).where((eb) => trackedRepo(eb, "m.repo"))
  .$if(!!o.repos, (b) => b.where(kx.inList(db, "m.repo", o.repos!)))
  .$if(!!o.hiddenOk, (b) => b.where(hiddenRepos(db, "m.repo", o.hiddenOk!)))
  .orderBy("m.repo").orderBy("m.first_seen_at").orderBy("m.head_sha");

/** mainCiQuery's rows per repo, as loadMainCi gives them. */
export function mainCiFrom(rows: readonly unknown[], out = new Map<string, MainHeadSummary[]>()): Map<string, MainHeadSummary[]> {
  for (const r of rows as MainHeadSummary[]) (out.get(r.repo) ?? out.set(r.repo, []).get(r.repo)!).push(r);
  return out;
}

/**
 * The heads that decide what a repo's history says (mainci/classify.ts `derive`), oldest first per tracked repo, each by its
 * result (its state once its checks ended, else its settled_state): the newest, the newest settled one, the last green one,
 * the last green or optional one and the first red one after it.
 * Only the newest and the newest settled carry their failing checks.
 */
export async function loadDecidingHeads(db: Db, hidden: HiddenRepos): Promise<Map<string, MainHeadSummary[]>> {
  return decidingFrom(await queryDb(db).all(decidingHeadsQuery(db, hidden)));
}

/** The deciding heads with the rank (`rn`, 1 the newest) and result each has in its repo: decidingHeadsQuery's rows before the pick. */
function rankedHeads(db: Db, hidden: HiddenRepos) {
  const q = queryDb(db);
  const newestFirst = q.k.selectFrom("main.main_ci as m").select([...SUMMARY, (eb) => eb.fn.agg<number>("row_number").over((o) => o.partitionBy("m.repo")
    .orderBy(eb.fn.coalesce("m.committed_at", "m.first_seen_at"), "desc").orderBy("m.first_seen_at", "desc").orderBy("m.head_sha", "desc")).as("rn")])
    .where((eb) => trackedRepo(eb, "m.repo")).where(hiddenRepos(db, "m.repo", hidden));
  // A head's result: its state once its checks ended, else the last result it had (a rerun of its checks runs).
  const results = q.k.selectFrom(newestFirst.as("n")).selectAll("n")
    .select((eb) => eb.case().when("n.state", "in", SETTLED).then(eb.ref("n.state")).else(eb.ref("n.settled_state")).end().as("result"));
  const marks = q.k.selectFrom(results.as("h")).selectAll("h")
    .select((eb) => eb.fn.min<number | null>(eb.case().when("h.result", "=", "green").then(eb.ref("h.rn")).end()).over((o) => o.partitionBy("h.repo")).as("green_rn"))
    .select((eb) => eb.fn.min<number | null>(eb.case().when("h.result", "in", ["green", "optional"]).then(eb.ref("h.rn")).end()).over((o) => o.partitionBy("h.repo")).as("ok_rn"))
    .select((eb) => eb.fn.min<number | null>(eb.case().when("h.result", "in", SETTLED).then(eb.ref("h.rn")).end()).over((o) => o.partitionBy("h.repo")).as("settled_rn"));
  return q.k.selectFrom(marks.as("g")).selectAll("g")
    .select((eb) => eb.fn.max<number | null>(eb.case().when(eb.and([eb("g.result", "=", "red"), eb.or([eb("g.ok_rn", "is", null), eb("g.rn", "<", eb.ref("g.ok_rn"))])])).then(eb.ref("g.rn")).end()).over((o) => o.partitionBy("g.repo")).as("red_rn"));
}

/** loadDecidingHeads' statement. */
export const decidingHeadsQuery = (db: Db, hidden: HiddenRepos) => queryDb(db).k.selectFrom(rankedHeads(db, hidden).as("m"))
  .select([...SUMMARY.filter((c) => c !== "m.failing"), (eb) => eb.case().when(eb.or([eb("m.rn", "=", 1), eb("m.rn", "=", eb.ref("m.settled_rn"))])).then(eb.ref("m.failing")).else("[]").end().as("failing")])
  .where((eb) => eb.or([eb("m.rn", "=", 1), eb("m.rn", "=", eb.ref("m.settled_rn")), eb("m.rn", "=", eb.ref("m.green_rn")), eb("m.rn", "=", eb.ref("m.ok_rn")), eb("m.rn", "=", eb.ref("m.red_rn"))]))
  .orderBy("m.repo").orderBy("m.rn", "desc");

/** decidingHeadsQuery's rows per repo, as loadDecidingHeads gives them. */
export function decidingFrom(rows: readonly unknown[]): Map<string, MainHeadSummary[]> {
  const out = new Map<string, MainHeadSummary[]>();
  for (const r of rows as MainHeadSummary[]) (out.get(r.repo) ?? out.set(r.repo, []).get(r.repo)!).push(r);
  return out;
}

/**
 * The stored failures (main_ci_failures' columns, as src/data/merge/ci-vs-main.ts failuresFrom reads them) of each tracked repo's
 * newest settled head when that head is red: the head a default-branch event names (src/mainci/emit.ts). Read in the same wave as
 * decidingHeadsQuery, before the caller knows which heads those are.
 */
export const settledRedFailuresQuery = (db: Db) => {
  const q = queryDb(db);
  return q.k.selectFrom("main_ci_failures as f").select(["f.repo", "f.head_sha", "f.state", "f.keys", "f.reason", "f.read_at"])
    .where((eb) => eb(eb.refTuple("f.repo", "f.head_sha"), "in",
      eb.selectFrom(rankedHeads(db, []).as("s")).select(["s.repo", "s.head_sha"]).whereRef("s.rn", "=", "s.settled_rn").where("s.result", "=", "red") as any));
};

/** settledRedFailuresQuery's rows: main_ci_failures' columns, for src/data/merge/ci-vs-main.ts failuresFrom. */
export async function loadSettledRedFailureRows(db: Db): Promise<unknown[]> {
  return await queryDb(db).all(settledRedFailuresQuery(db), { label: "mirror.loadSettledRedFailureRows" });
}

/** runningMainHeadsQuery's rows: the running heads a poll may read again, before the tips are known. */
export async function loadRunningMainHeads(db: Db, since: string, perRepo: number): Promise<{ repo: string; head_sha: string; branch: string }[]> {
  return await queryDb(db).all(runningMainHeadsQuery(db, since, perRepo), { label: "mirror.loadRunningMainHeads" });
}

/** When each kept default-branch head of `repo` was first seen and committed, oldest first, tracked or not (the no-new-failures rule's run bases). */
export async function loadMainHeadTimes(db: Db, repo: string): Promise<{ head_sha: string; first_seen_at: string; committed_at: string | null }[]> {
  const q = queryDb(db);
  return await q.all(q.k.selectFrom("main.main_ci as m").select(["m.head_sha", "m.first_seen_at", "m.committed_at"]).where("m.repo", "=", repo).orderBy("m.first_seen_at"));
}

/**
 * The newest head of `head`'s repo before it (in derive's order: commit time, else first seen, then first seen) whose checks
 * ended or once had a result: the last commit before `head` that CI actually tested. Null when none is kept.
 */
export async function loadTestedMainHeadBefore(db: Db, head: Pick<MainHeadRow, "repo" | "head_sha" | "committed_at" | "first_seen_at">): Promise<MainHeadRow | null> {
  const q = queryDb(db);
  const key = head.committed_at ?? head.first_seen_at;
  const rows = await q.all(q.k.selectFrom("main.main_ci as m").select(kx.cols("main_ci", "m")).where("m.repo", "=", head.repo).where("m.head_sha", "!=", head.head_sha)
    .where((eb) => eb.or([eb("m.state", "in", SETTLED), eb("m.settled_state", "is not", null)]))
    .where((eb) => eb.or([
      eb(eb.fn.coalesce("m.committed_at", "m.first_seen_at"), "<", key),
      eb.and([eb(eb.fn.coalesce("m.committed_at", "m.first_seen_at"), "=", key), eb("m.first_seen_at", "<", head.first_seen_at)]),
    ]))
    .orderBy((eb) => eb.fn.coalesce("m.committed_at", "m.first_seen_at"), "desc").orderBy("m.first_seen_at", "desc").limit(1), { label: "mirror.loadTestedMainHeadBefore" });
  return rows[0] ?? null;
}

/** Heads keyed "repo@sha" (missing ones have no entry). */
export async function loadMainCiAt(db: Db, pairs: { repo: string; sha: string }[]): Promise<Map<string, MainHeadRow>> {
  const out = new Map<string, MainHeadRow>();
  if (!pairs.length) return out;
  const q = queryDb(db);
  for (const part of kx.chunks(pairs)) {
    const rows = await q.all(q.k.selectFrom("main.main_ci as m").select(kx.cols("main_ci", "m")).where(kx.tupleIn(db, ["m.repo", "m.head_sha"], part.map((p) => [p.repo, p.sha]), ["text", "text"])));
    for (const r of rows) out.set(`${r.repo}@${r.head_sha}`, r);
  }
  return out;
}

/** The head the latest poll saw in each repo (every poll refreshes `updated_at` of the tip it reads, so a force push back to an older commit counts; a head read again later (saveMainHeads `reread`) keeps its `updated_at`). */
export async function loadLatestMainHeads(db: Db, repos?: string[]): Promise<Map<string, LatestMainHead>> {
  const out = new Map<string, LatestMainHead>();
  if (repos && !repos.length) return out;
  const q = queryDb(db);
  const rows = repos
    ? await q.all(latestMainHeadsQuery(db, repos))
    : await q.all(q.k.selectFrom(q.k.selectFrom("main.main_ci as m")
      .select((eb) => ["m.repo", "m.head_sha", "m.state", "m.committed_at", "m.updated_at", eb.fn.agg<number>("row_number").over((o) => o.partitionBy("m.repo").orderBy("m.updated_at", "desc").orderBy("m.first_seen_at", "desc")).as("rn")]).as("t"))
      .select(["t.repo", "t.head_sha", "t.state", "t.committed_at", "t.updated_at"]).where("t.rn", "=", 1));
  return latestMainHeadsFrom(rows, out);
}

/** loadLatestMainHeads' statement for named repos: each one's newest row through the index main_ci_repo_latest, so the repo's history is never read whole. */
export function latestMainHeadsQuery(db: Db, repos: readonly string[]) {
  const q = queryDb(db);
  const newest = q.k.selectFrom("main.main_ci as x").select("x.head_sha").whereRef("x.repo", "=", "r.repo" as never).orderBy("x.updated_at", "desc").orderBy("x.first_seen_at", "desc").limit(1);
  return q.k.selectFrom(kx.valuesTable(db, repos.map((repo) => ({ repo })), { repo: "text" }, "r"))
    .innerJoin("main.main_ci as m", (j) => j.onRef("m.repo", "=", "r.repo").on("m.head_sha", "=", newest))
    .select(["m.repo", "m.head_sha", "m.state", "m.committed_at", "m.updated_at"]);
}

/** Adds loadLatestMainHeads' rows to `out`, by repo. */
export function latestMainHeadsFrom(rows: readonly { repo: string; head_sha: string; state: string; committed_at: string | null; updated_at: string }[], out = new Map<string, LatestMainHead>()): Map<string, LatestMainHead> {
  for (const r of rows) out.set(r.repo, { head_sha: r.head_sha, state: r.state, committed_at: r.committed_at, updated_at: r.updated_at });
  return out;
}

/** Default-branch heads per repo whose CI times tell how long the repo's CI takes (src/core/rules.ts ciReportBound). */
const CI_TIME_HEADS = 20;

/**
 * Per repo, the time (ms) its newest settled default-branch heads took from first seen to their settled state; heads first seen
 * already settled tell nothing and are left out.
 */
export async function loadMainCiTimes(db: Db): Promise<Map<string, number[]>> {
  const q = queryDb(db);
  const ranked = q.k.selectFrom("main.main_ci as m").where("m.state", "in", SETTLED).whereRef("m.state_changed_at", ">", "m.first_seen_at")
    // Not the heads a re-read settled: their state_changed_at (after updated_at) is when the poll asked again, not when CI ended.
    .whereRef("m.state_changed_at", "<=", "m.updated_at")
    .select((eb) => ["m.repo", "m.first_seen_at", "m.state_changed_at", eb.fn.agg<number>("row_number").over((o) => o.partitionBy("m.repo").orderBy("m.first_seen_at", "desc")).as("rn")]);
  const rows = await q.all(q.k.selectFrom(ranked.as("t")).select(["t.repo", "t.first_seen_at", "t.state_changed_at"]).where("t.rn", "<=", CI_TIME_HEADS), { label: "mirror.loadMainCiTimes" });
  const out = new Map<string, number[]>();
  for (const r of rows) {
    const ms = Date.parse(r.state_changed_at) - Date.parse(r.first_seen_at);
    if (Number.isFinite(ms) && ms > 0) out.set(r.repo, [...(out.get(r.repo) ?? []), ms]);
  }
  return out;
}
