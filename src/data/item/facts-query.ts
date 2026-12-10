// The per-item rows of item facts (src/item/facts.ts gatherFirst) in one statement per 500 items: a SELECT whose columns are the
// rows each of gatherFirst's loaders reads, as JSON, all from one snapshot. Each column is that loader's own statement over the
// whole key set (or a superset its decode narrows), and each is decoded by that loader's own decode, so the maps are the ones the
// loaders give. The sets that depend on other rows (the PR heads, the issues' implementation PRs, the approvers, the authors) are
// subqueries over the items' rows in the same statement.
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import type { ItemKey, ItemRow } from "../../item/contract.ts";
import type { Question } from "../../item/contract.ts";
import type { EffectRow } from "../../effects/contract.ts";
import type { Task } from "../../task/contract.ts";
import { registerKeySource, namedKeys, type KeySource } from "../keys.ts";
import { effectsFrom, effectsQuery, itemRowsFrom, itemRowsQuery, openQuestionsFrom, openQuestionsQuery } from "./index.ts";
import { carryCandidatesQuery, liveTasksQuery, ownChainQuery, tasksFrom, tasksWindowQuery, triesQueries, type TriesRows } from "../task/index.ts";
import { linksFrom, linksQuery, liveRepinsQuery, prDepsFrom, prDepsQuery, repoDepsFrom, repoDepsQuery, type ItemLink, type PrDeps, type RepoDep } from "../deps/index.ts";
import { itemsFrom, itemsQuery, prMirrorFrom, prMirrorQuery } from "../mirror/items.ts";
import { checksFrom, checksQuery, gatesFrom, gatesQuery, repoCiSignalsFrom, repoCiSignalsQuery } from "../mirror/checks.ts";
import { commitsQuery, filesQuery, rowsByRef } from "../mirror/activity.ts";
import { itemReadsFrom, itemReadsQuery } from "../mirror/sync.ts";
import { authorCommentStatsFrom, authorCommentStatsQuery } from "../mirror/comments.ts";
import { latestMainHeadsFrom, latestMainHeadsQuery } from "../mirror/mainci.ts";
import type { CommentStats, CommitRow, FileRow, Gate, ItemOf, LatestMainHead, PrChecksView, PrMirror, RepoCiSignals } from "../mirror/types.ts";
import { madePushesFrom, madePushesQuery } from "../control/pushes.ts";
import type { MadePush } from "../control/types.ts";
import { runApprovalsFrom, runApprovalsQuery } from "../merge/run-approvals.ts";
import { batchMembershipFrom, batchMembershipQuery } from "../merge/facts.ts";
import { releasedHeadsFrom, releasedHeadsQuery } from "../merge/batches.ts";
import { batchViews, toBatchView } from "../merge/read.ts";
import { ejectionsFrom, ejectionsQuery } from "../merge/train.ts";
import type { BatchMembership, BatchView, RunApproval } from "../merge/types.ts";
import type { Ejection } from "../../merge/train/types.ts";
import { permissionsFrom, permissionsOfQuery } from "../access/permissions.ts";
import type { PermEntry } from "../access/types.ts";
import { quietFrom, quietQuery } from "../security/quiet.ts";
import { settledFrom, settledQuery } from "../triage/classify.ts";
import { landingFrom, landingQueries } from "../landing/index.ts";
import type { Settled } from "../triage/types.ts";

/** Items per statement. */
export const FACTS_CHUNK = 500;

type Pairs = readonly (readonly [string, number])[];

// The implementation PRs the issues among the keys name (item_state.pr_number), for loadItems' `ref` preset.
registerKeySource<{ pairs: Pairs }>("item.factsImpls", (db, { pairs }) => queryDb(db).k.selectFrom("item_state as s")
  .select((eb) => ["s.repo", eb.ref("s.pr_number").$castTo<number>().as("number")]).where(kx.refIn(db, "s", pairs)).where("s.kind", "=", "issue").where("s.pr_number", "is not", null));

/** What gatherFirst's per-item loaders read, for every key with rows; the caller narrows each map to the keys its loader takes. */
export type FactsRows = {
  rows: Map<string, ItemRow>;
  live: Map<string, Task[]>;
  links: { from: Map<string, ItemLink[]>; to: Map<string, ItemLink[]> };
  latestMain: Map<string, LatestMainHead>;
  prs: Map<string, PrMirror>;
  cards: Map<string, ItemOf<"card">>;
  /** The `ref` rows of the implementation PRs the keys' issue rows name. */
  impls: Map<string, ItemOf<"ref">>;
  checks: Map<string, PrChecksView>;
  commits: Map<string, CommitRow[]>;
  files: Map<string, FileRow[]>;
  made: Map<string, MadePush[]>;
  approvals: Map<string, RunApproval>;
  membership: Map<string, BatchMembership>;
  reads: Map<string, string>;
  gates: Map<string, Gate>;
  quiet: Set<string>;
  prDeps: Map<string, PrDeps>;
  released: Map<string, string>;
  /** The permission of each key's approver on the key's repo, by permKey. */
  perms: Map<string, PermEntry>;
  questions: Map<string, Question>;
  tasks: Map<string, Task[]>;
  effects: Map<string, EffectRow[]>;
  settled: Map<string, Settled>;
  /** Comment stats by ref and author, for the PR's mirror author and the carried PR's author. */
  comments: Map<string, Map<string, CommentStats>>;
  /** The active batches the keys are members of. */
  batches: Map<number, BatchView>;
  /** triesAtMany's rows at each key's head (a PR's mirror head, none for an issue) and tries window, with the carry rows. */
  tries: TriesRows;
  /** loadLanding's rows at any head (landingFrom narrows them to the heads). */
  landing: { refusals: Parameters<typeof landingFrom>[0][number][]; resolutions: Parameters<typeof landingFrom>[1][number][] };
  /** The ejections at any head, by `<repo>#<n>@<head>`. */
  ejections: Map<string, Ejection & { car: number }>;
  /** The keys' repos' CI signals (loadRepoCiSignals) and pins on other repos (loadRepoDeps). */
  ciSignals: Map<string, RepoCiSignals>;
  repoDeps: RepoDep[];
};

/** A JSON row set's rows as a plain read gives them: Postgres JSON booleans as 1/0, and a value SQLite embedded as JSON (a nested row set) as its text. */
export function rowsOf(v: unknown): Record<string, any>[] {
  const rows = kx.parseJsonRows<Record<string, unknown>>(typeof v === "string" ? v : v == null ? null : JSON.stringify(v));
  for (const r of rows) for (const key in r) {
    const x = r[key];
    if (typeof x === "boolean") r[key] = x ? 1 : 0;
    else if (x !== null && typeof x === "object") r[key] = JSON.stringify(x);
  }
  return rows;
}

/**
 * The columns of one chunk's statement: one JSON row set per loader. Another statement may carry them as its own columns (the
 * facts context's, src/item/facts-context.ts), so a facts load of up to FACTS_CHUNK keys needs no statement of its own for them.
 */
export function factsColumns(db: Db, keys: readonly ItemKey[], o: { taskWindow: number }): Record<string, kx.ColumnRead> {
  const q = queryDb(db);
  const pairs: Pairs = keys.map((k) => [k.repo, k.number] as const);
  const refs: KeySource = keys.map((k) => ({ repo: k.repo, number: k.number }));
  const repos = [...new Set(keys.map((k) => k.repo))];
  // Each key's head (a PR's mirror head; none for an issue) and tries window, as gatherFirst gives them to triesAtMany.
  const want = q.k.selectFrom("item_state as s").leftJoin("items as i", (j) => j.onRef("i.repo", "=", "s.repo").onRef("i.number", "=", "s.number"))
    .select((eb) => ["s.repo", "s.number", eb.case().when("s.kind", "=", "pr").then(eb.ref("i.head_oid")).end().as("head"), "s.tries_since as since"])
    .where(kx.refIn(db, "s", pairs));
  // The candidate authors of each key's comments: the mirror's author and a carried PR's author.
  const authors = q.k.selectFrom("items as i").select(["i.repo", "i.number", "i.author"]).where(kx.refIn(db, "i", pairs)).where("i.author", "is not", null)
    .union(q.k.selectFrom("item_state as s").select((eb) => ["s.repo", "s.number", kx.jsonText(db, eb.ref("s.carried_from"), "$.author").as("author")])
      .where(kx.refIn(db, "s", pairs)).where("s.carried_from", "is not", null));
  const approvers = q.k.selectFrom("item_state as s").select(["s.approved_by as login", "s.repo"]).where(kx.refIn(db, "s", pairs)).where("s.approved_by", "is not", null);
  const t = triesQueries(db, want.as("k"), pairs);
  const landing = landingQueries(db, pairs);
  return {
    rows: itemRowsQuery(db, pairs), live: liveTasksQuery(db, pairs), links: linksQuery(db, pairs), repins: liveRepinsQuery(db), latestMain: latestMainHeadsQuery(db, repos),
    prs: prMirrorQuery(db, refs), cards: itemsQuery(db, refs, "card"), impls: itemsQuery(db, namedKeys("item.factsImpls", { pairs }), "ref"),
    checks: checksQuery(db, refs), commits: commitsQuery(db, refs), files: filesQuery(db, refs), made: madePushesQuery(db, refs), approvals: runApprovalsQuery(db, refs),
    membership: batchMembershipQuery(db, refs), reads: itemReadsQuery(db, refs), gates: gatesQuery(db, refs), quiet: quietQuery(db, keys.map((k) => `${k.repo}#${k.number}`)), prDeps: prDepsQuery(db, pairs),
    released: releasedHeadsQuery(db, keys), perms: permissionsOfQuery(db, approvers.as("w")), questions: openQuestionsQuery(db, pairs), tasks: tasksWindowQuery(db, pairs, o.taskWindow),
    effects: effectsQuery(db, pairs), settled: settledQuery(db, refs), comments: authorCommentStatsQuery(db, authors.as("k")),
    batches: batchViews(db).where("b.id", "in", batchMembershipQuery(db, refs).clearSelect().clearOrderBy().select("b.id")),
    triesTasks: t.tasks, triesRuns: t.runs, own: ownChainQuery(db, pairs), carry: carryCandidatesQuery(db, want.as("k"), pairs),
    refusals: landing.refusals, resolutions: landing.resolutions, ejections: ejectionsQuery(db).where(kx.refIn(db, "merge_ejections", pairs)),
    repoDeps: repoDepsQuery(db, { repos }), ...Object.fromEntries(repos.map((repo, i) => [`ciSignals${i}`, repoCiSignalsQuery(db, repo)])),
  };
}

function factsQuery(db: Db, keys: readonly ItemKey[], o: { taskWindow: number }) {
  return queryDb(db).k.selectNoFrom(Object.entries(factsColumns(db, keys, o)).map(([name, part]) => kx.jsonRows(db, part as never).as(name)));
}

/** FactsRows with no rows, for addFactsRows to fill. */
export function emptyFactsRows(): FactsRows {
  return {
    rows: new Map(), live: new Map(), links: { from: new Map(), to: new Map() }, latestMain: new Map(), prs: new Map(), cards: new Map(), impls: new Map(), checks: new Map(),
    commits: new Map(), files: new Map(), made: new Map(), approvals: new Map(), membership: new Map(), reads: new Map(), gates: new Map(), quiet: new Set(), prDeps: new Map(),
    released: new Map(), perms: new Map(), questions: new Map(), tasks: new Map(), effects: new Map(), settled: new Map(), comments: new Map(), batches: new Map(),
    tries: { tasks: [], runs: [], own: [], carry: [] }, landing: { refusals: [], resolutions: [] }, ejections: new Map(), ciSignals: new Map(), repoDeps: [],
  };
}

/** Reads FactsRows for `keys`: one statement per FACTS_CHUNK keys, each alone (its JSON is not wrapped again by a Postgres wave). */
export async function loadFactsRows(db: Db, keys: readonly ItemKey[], o: { taskWindow: number }): Promise<FactsRows> {
  const out = emptyFactsRows();
  const q = queryDb(db);
  for (const part of kx.chunks(keys, FACTS_CHUNK)) {
    const raw = ((await q.get(factsQuery(db, part, o), { alone: true, label: "item.loadFactsRows" })) ?? {}) as Record<string, unknown>;
    addFactsRows(out, part, (name) => raw[name]);
  }
  return out;
}

/**
 * Adds one chunk's columns (factsColumns of `part`), as `col` gives each column's value, to `out`. The repo pins are kept whole
 * per repo: a repo's rows are whole in each chunk that names it, so a later chunk's replace an earlier one's.
 */
export function addFactsRows(out: FactsRows, part: readonly ItemKey[], col: (name: string) => unknown): void {
  const r = (name: string): any[] => rowsOf(col(name));
  const add = <K, V>(into: Map<K, V>, from: Map<K, V>): void => { for (const [k, v] of from) into.set(k, v); };
  itemRowsFrom(r("rows"), out.rows);
  tasksFrom(r("live"), out.live);
  const links = linksFrom(r("links"), r("repins"), part);
  add(out.links.from, links.from);
  add(out.links.to, links.to);
  latestMainHeadsFrom(r("latestMain"), out.latestMain);
  prMirrorFrom(r("prs"), out.prs);
  itemsFrom(r("cards"), out.cards);
  itemsFrom(r("impls"), out.impls);
  checksFrom(r("checks"), out.checks);
  add(out.commits, rowsByRef<CommitRow>(r("commits")));
  add(out.files, rowsByRef<FileRow>(r("files")));
  madePushesFrom(r("made"), out.made);
  add(out.approvals, runApprovalsFrom(r("approvals")));
  add(out.membership, batchMembershipFrom(r("membership")));
  add(out.reads, itemReadsFrom(r("reads")));
  gatesFrom(r("gates"), out.gates);
  for (const ref of quietFrom(r("quiet"))) out.quiet.add(ref);
  prDepsFrom(r("prDeps"), out.prDeps);
  add(out.released, releasedHeadsFrom(r("released")));
  permissionsFrom(r("perms"), out.perms);
  openQuestionsFrom(r("questions"), out.questions);
  tasksFrom(r("tasks"), out.tasks);
  effectsFrom(r("effects"), out.effects);
  add(out.settled, settledFrom(r("settled")));
  add(out.comments, authorCommentStatsFrom(r("comments")));
  for (const b of r("batches")) { const v = toBatchView(b); out.batches.set(v.id, v); }
  // One at a time: a chunk's rows can outnumber the arguments a call takes.
  for (const [into, name] of [[out.tries.tasks, "triesTasks"], [out.tries.runs, "triesRuns"], [out.tries.own, "own"], [out.tries.carry, "carry"], [out.landing.refusals, "refusals"], [out.landing.resolutions, "resolutions"]] as const) {
    for (const row of r(name)) (into as unknown[]).push(row);
  }
  add(out.ejections, ejectionsFrom(r("ejections")));
  const repos = [...new Set(part.map((k) => k.repo))];
  repoCiSignalsFrom(repos.flatMap((_, i) => r(`ciSignals${i}`)), repos, out.ciSignals);
  // In the statement's order (by repo, then upstream).
  const deps = new Map(out.repoDeps.map((d) => [`${d.repo}\u0000${d.upstream}`, d] as const));
  for (const d of repoDepsFrom(r("repoDeps"))) deps.set(`${d.repo}\u0000${d.upstream}`, d);
  out.repoDeps = [...deps.values()];
}
