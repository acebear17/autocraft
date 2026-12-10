// reads: item_state, tasks, questions, mirror.items, mirror.comments, triage.item_rank, triage.item_areas, triage.dupe_group_items,
//        triage.classifications, discord.discord_mentions, intake.outside_holds, chat.chat_messages, chat.chat_conversations, access.access
// The Items browser's qualifiers (src/core/item-query.ts) over the new core's rows. Every statement starts from one derived table,
// aliased `x`: an item_state row with its mirror card, rank, area, Discord count and linked item. item_state's own columns keep
// their names (so the label conditions read them as they are); the mirror's state and times are `gh_state`, `gh_created`, `gh_updated`.
import type { Expression, SqlBool } from "kysely";
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { itemOfValue, KINDS, updatedRange, type ItemQuery, type QueryTerm, type StepValue } from "../../core/item-query.ts";
import { ownedBy } from "../../owners.ts";
import { heldExpr } from "../intake/fragments.ts";
import { quietPrExpr } from "../security/fragments.ts";
import { hasSecurityVerdict, isDuplicateClose } from "../triage/fragments.ts";

/** Who reads: `login` for is:mine and is:asked; `staff` sees the security-raised priority. */
export type QueryReader = { login: string | null; staff: boolean };

const MAINTAINER_ASSOCIATIONS = ["OWNER", "MEMBER", "COLLABORATOR"];
const CI: Record<string, string[]> = { green: ["SUCCESS"], red: ["FAILURE", "ERROR"], pending: ["PENDING", "EXPECTED"] };
const GH_STATE: Record<string, string> = { open: "OPEN", closed: "CLOSED", merged: "MERGED" };
const LIVE_TASK = ["queued", "running"];
/** The states `unmoved:` looks at: the open ones, whose `updated_at` is the row's last write of any kind, not only a state change. */
const UNMOVED_STATES = ["working", "waiting", "asking", "parked"];
const one = (eb: kx.AnyEb) => eb.lit(1).as("one");

/** The derived table of the items of `repos`; `inner` adds conditions on the item_state row `s` and the mirror row `i`. */
export function coreFacts(db: Db, repos: readonly string[], r: QueryReader, inner: (eb: kx.AnyEb) => Expression<SqlBool>[] = () => []) {
  const k = queryDb(db).k as any;
  const inRepos = (col: string) => kx.inList(db, col, [...repos]);
  const mentions = k.selectFrom("main.discord_mentions as dm0").select((eb: any) => ["dm0.repo", "dm0.number", eb.fn.countAll().as("n")])
    .where(inRepos("dm0.repo")).groupBy(["dm0.repo", "dm0.number"]);
  // The PRs that close each issue, the lowest number first; a PR closed without a merge closes nothing.
  const closers = k.selectFrom(["main.items as lp", kx.jsonEach(db, "lp.closing_issues", "lj", "bigint")])
    .select((eb: any) => ["lp.repo", eb.cast(eb.ref("lj.value"), "integer").as("issue"), eb.fn.min("lp.number").as("pr")])
    .where("lp.kind", "=", "pr").where("lp.state", "<>", "CLOSED").where("lp.closing_issues", "is not", null).where(inRepos("lp.repo")).groupBy(["lp.repo", "lj.value"]);
  const rank = (path: string) => kx.jsonText(db, "r.breakdown", path);
  const bot = (eb: any) => eb.or([eb(eb.fn.coalesce("i.author_type", eb.val("")), "=", "Bot"), eb(eb.fn.coalesce("i.author", eb.val("")), "like", "%[bot]")]);
  return k.selectFrom("main.item_state as s")
    .leftJoin("main.items as i", (j: any) => j.onRef("i.repo", "=", "s.repo").onRef("i.number", "=", "s.number"))
    .leftJoin("main.item_rank as r", (j: any) => j.onRef("r.repo", "=", "s.repo").onRef("r.number", "=", "s.number"))
    .leftJoin(mentions.as("dm"), (j: any) => j.onRef("dm.repo", "=", "s.repo").onRef("dm.number", "=", "s.number"))
    .leftJoin(closers.as("cl"), (j: any) => j.onRef("cl.repo", "=", "s.repo").onRef("cl.issue", "=", "s.number"))
    .leftJoin("main.item_areas as ia", (j: any) => j.onRef("ia.repo", "=", "s.repo").onRef("ia.number", "=", "s.number"))
    .leftJoin("main.merge_checks as mc", (j: any) => j.onRef("mc.repo", "=", "s.repo").onRef("mc.number", "=", "s.number"))
    .leftJoin("main.pr_checks as pc", (j: any) => j.onRef("pc.repo", "=", "s.repo").onRef("pc.number", "=", "s.number"))
    .where((eb: any) => eb.and([inRepos("s.repo"), ...inner(eb)]))
    .select((eb: any) => [
      "s.repo", "s.number", "s.kind", "s.state", "s.goal", "s.wait_kind", "s.parked_kind", "s.started_by", "s.approved_by", "s.parked_by", "s.author_ask_by",
      "s.weight", "s.parts", "s.pr_number", "s.merge_mode", "s.updated_at", "i.is_draft", "i.title", "i.author", "i.labels", "i.head_oid", "r.score", "ia.area",
      ciWithoutOwnCheck(eb).as("ci_state"),
      eb.ref("i.state").as("gh_state"), eb.ref("i.created_at").as("gh_created"), eb.ref("i.updated_at").as("gh_updated"),
      // As the pipeline judges authors: the repo's collaborators are the team, bots aside.
      eb.case().when(eb.and([eb("i.author", "is not", null), eb(eb.fn.coalesce("i.author_association", eb.val("")), "not in", MAINTAINER_ASSOCIATIONS), eb.not(bot(eb))])).then(1).else(0).end().as("outside"),
      eb.fn.coalesce("i.comments_count", eb.lit(0)).as("comments"),
      eb.fn.coalesce("i.reactions_count", eb.lit(0)).as("reactions"),
      eb.fn.coalesce("dm.n", eb.lit(0)).as("discord"),
      // Staff see the level with the security raise; others the rated level, which says nothing about security findings.
      eb.case().when(rank("$.rated"), "is", null).then(null).else(r.staff ? rank("$.level") : rank("$.rated")).end().as("priority"),
      eb.case().when(rank("$.sizeSource"), "in", ["lines", "plan"]).then(rank("$.size")).else(null).end().as("size"),
      rank("$.type").as("classified"),
      eb.case().when("s.kind", "=", "pr").then(kx.jsonNum(db, "i.closing_issues", "$[0]")).else(eb.fn.coalesce("s.pr_number", "cl.pr")).end().as("linked"),
    ]);
}

/**
 * The PR's CI rollup without AutoCraft's own "AutoCraft merge" check (src/merge/check.ts). While that check is in progress at the
 * head, GitHub's rollup reads PENDING whatever the other checks do; the stored checks at the head, which leave it out, say what they
 * do. Stored checks that all ran SKIPPED or NEUTRAL roll up to SUCCESS; none at all is no CI.
 */
const ciWithoutOwnCheck = (eb: any) => {
  const lit = kx.literal;
  return eb.case()
    .when(eb.and([eb("i.ci_state", "=", lit("PENDING")), eb("mc.status", "=", lit("in_progress")), eb("mc.head", "=", eb.ref("i.head_oid")), eb("pc.head_oid", "=", eb.ref("i.head_oid"))]))
    .then(eb.case()
      .when("pc.overall", "=", lit("success")).then(lit("SUCCESS"))
      .when("pc.overall", "=", lit("failure")).then(lit("FAILURE"))
      .when("pc.overall", "=", lit("pending")).then(lit("PENDING"))
      .when(eb.and([eb("pc.overall", "=", lit("none")), eb("pc.checks", "<>", lit("[]"))])).then(lit("SUCCESS"))
      .end())
    .else(eb.ref("i.ci_state")).end();
};

/** The labels of `x` include one of `names`, case-insensitively. */
const hasLabel = (db: Db, eb: kx.AnyEb, names: string[]) =>
  eb.exists(kx.schemaEb(eb).selectFrom(kx.jsonEach(db, eb.fn.coalesce("x.labels", eb.val("[]")), "lb") as any).select(one(eb))
    .where(kx.inList(db, eb.fn("lower", ["lb.value"]), names.map((n) => n.toLowerCase()))));

/** A comment on `x` by a maintainer of the repo: an owner, member or collaborator, or a dashboard operator or maintainer. */
const maintainerReplied = (db: Db, eb: kx.AnyEb) => {
  const e = eb as any;
  return eb.exists(e.selectFrom("main.comments as c").select(one(eb)).whereRef("c.repo", "=", "x.repo").whereRef("c.number", "=", "x.number")
    .where("c.author", "is not", null).where((w: any) => w.not(kx.ciEq(db, "c.author", w.fn.coalesce("x.author", w.val("")))))
    .where((w: any) => w.or([
      w("c.author_association", "in", MAINTAINER_ASSOCIATIONS),
      w.exists(w.selectFrom("main.access as a").select(one(w)).where(kx.ciEq(db, "a.login", "c.author")).where("a.role", "in", ["operator", "maintainer"])),
    ])));
};

/** A live task of `x` (queued or running) of one of `kinds`, and with `scopes` of one of those scopes. */
const liveTask = (eb: kx.AnyEb, kinds: string[], scopes?: string[]) => {
  let t = (eb as any).selectFrom("main.tasks as lt").select(one(eb)).whereRef("lt.repo", "=", "x.repo").whereRef("lt.number", "=", "x.number")
    .where("lt.state", "in", LIVE_TASK).where("lt.kind", "in", kinds);
  if (scopes) t = t.where("lt.scope", "in", scopes);
  return eb.exists(t);
};

/** An open question of `x` whose inbox holds `login`, or a note to `login` on `x` they have not read. */
const asks = (db: Db, eb: kx.AnyEb, login: string) => eb.or([
  eb.exists((eb as any).selectFrom(["main.questions as qa", kx.jsonEach(db, "qa.inbox", "qi")]).select(one(eb)).whereRef("qa.repo", "=", "x.repo").whereRef("qa.number", "=", "x.number")
    .where("qa.state", "=", "open").where(kx.ciEq(db, "qi.value", eb.val(login)))),
  eb.exists((eb as any).selectFrom("main.item_notes as na").select(one(eb)).whereRef("na.repo", "=", "x.repo").whereRef("na.number", "=", "x.number")
    .where("na.read_at", "is", null).where(kx.ciEq(db, "na.to_login", eb.val(login)))),
]);

/** I started, approved, held or asked the author on it, answered one of its questions, or wrote in its conversation. */
const mine = (db: Db, eb: kx.AnyEb, login: string | null) => {
  if (!login) return eb.lit(false) as unknown as Expression<SqlBool>;
  const e = eb as any;
  const me = eb.val(login);
  const by = (col: string) => kx.ciEq(db, eb.fn.coalesce(col, eb.val("")), me);
  return eb.or([
    by("x.started_by"), by("x.approved_by"), by("x.parked_by"), by("x.author_ask_by"),
    eb.exists(e.selectFrom("main.questions as qm").select(one(eb)).whereRef("qm.repo", "=", "x.repo").whereRef("qm.number", "=", "x.number").where(kx.ciEq(db, e.fn.coalesce("qm.answered_by", e.val("")), me))),
    eb.exists(e.selectFrom("main.chat_messages as mm").innerJoin("main.chat_conversations as mc", "mc.id", "mm.conversation_id").select(one(eb))
      .whereRef("mc.repo", "=", "x.repo").whereRef("mc.number", "=", "x.number").where("mm.kind", "=", "said").where(kx.ciEq(db, "mm.author", me))),
  ]);
};

/**
 * `autocraft:` values as the new core's labels (src/data/views/core-items.ts labelCond): running is Working, waiting is Waiting,
 * author is Waiting for author, stopped is Needs answer, held is On hold, backlog is Backlog, done is Merged or Closed, none is Not started.
 */
function autocraftExpr(eb: kx.AnyEb, v: string): Expression<SqlBool> {
  const e = eb as any;
  switch (v) {
    case "running": return e("x.state", "=", "working");
    case "waiting": return e.or([e.and([e("x.state", "=", "idle"), e("x.goal", "is not", null)]), e.and([e("x.state", "=", "waiting"), e(e.fn.coalesce("x.wait_kind", e.val("")), "!=", "author")])]);
    case "author": return e.and([e("x.state", "=", "waiting"), e("x.wait_kind", "=", "author")]);
    case "stopped": return e("x.state", "=", "asking");
    case "held": return e.and([e("x.state", "=", "parked"), e(e.fn.coalesce("x.parked_kind", e.val("")), "!=", "backlog")]);
    case "backlog": return e.and([e("x.state", "=", "parked"), e("x.parked_kind", "=", "backlog")]);
    case "done": return e("x.state", "in", ["merged", "closed"]);
    default: return e.and([e("x.state", "=", "idle"), e("x.goal", "is", null)]);
  }
}

/** `step:` values as the new core's live work: the live task's kind (and review scope), the merge queue, or an open question. */
function stepExpr(eb: kx.AnyEb, v: StepValue): Expression<SqlBool> {
  const e = eb as any;
  switch (v) {
    case "implement": return liveTask(eb, ["implement"]);
    case "review": return liveTask(eb, ["review"], ["full", "issue", "investigate"]);
    case "review-again": case "new-commits": return liveTask(eb, ["review"], ["delta", "final", "pre-merge", "fix-check"]);
    case "fix-up": return liveTask(eb, ["fix", "do"]);
    case "update": return liveTask(eb, ["update"]);
    case "fix-ci": return liveTask(eb, ["ci-fix", "conflict"]);
    case "batch": return e("x.merge_mode", "=", "batch");
    case "merge": return e("x.merge_mode", "=", "direct");
    default: return e("x.state", "=", "asking");
  }
}

/** One term as a condition on `x`, before its negation; null for a term the new core has no facts for (`is:stale`). */
function termExpr(db: Db, eb: kx.AnyEb, r: QueryReader, t: QueryTerm): Expression<SqlBool> | null {
  const vs = t.values;
  const e = eb as any;
  const any = (es: Expression<SqlBool>[]) => (es.length === 1 ? es[0]! : eb.or(es));
  switch (t.key) {
    case "type": return e("x.kind", "in", vs);
    case "state": return e("x.gh_state", "in", vs.map((v) => GH_STATE[v]!));
    case "label": return hasLabel(db, eb, vs);
    case "priority": return e("x.priority", "in", vs);
    case "size": return e("x.size", "in", vs);
    case "kind": return e("x.classified", "in", vs.map((v) => KINDS[v]!));
    case "repo": return kx.inList(db, "x.repo", vs);
    case "author": return any(vs.map((v) => kx.ciEq(db, "x.author", eb.val(v))));
    case "area": {
      const named = vs.filter((v) => v !== "none");
      return any([...(named.length ? [kx.inList(db, eb.fn("lower", ["x.area"]), named.map((n) => n.toLowerCase()))] : []), ...(vs.includes("none") ? [e("x.area", "is", null)] : [])]);
    }
    case "discord": return e("x.discord", ">", 0);
    case "ci": return e("x.ci_state", "in", vs.flatMap((v) => CI[v]!));
    // A review task of the current head ended without a question or a failure, and no part is still planned.
    case "review": return eb.and([
      eb.exists(e.selectFrom("main.tasks as rt").select(one(eb)).whereRef("rt.repo", "=", "x.repo").whereRef("rt.number", "=", "x.number")
        .where("rt.kind", "=", "review").where("rt.state", "=", "done").where("rt.outcome", "not in", ["needs-decision", "failed"]).whereRef("rt.head_at_start", "=", "x.head_oid")),
      eb.not(eb.exists(kx.schemaEb(eb).selectFrom(kx.jsonEach(db, "x.parts", "pe") as any).select(one(eb)).where(kx.jsonText(db, "pe.value", "$.state"), "=", "planned"))),
    ]);
    case "autocraft": return any(vs.map((v) => autocraftExpr(eb, v)));
    case "step": return any(vs.map((v) => stepExpr(eb, v as StepValue)));
    case "wait": return e(e.fn.coalesce("x.wait_kind", e.val("")), "in", vs);
    // The values are alternatives: the shortest time matches the most items.
    case "unmoved": {
      const hours = Math.min(...vs.map((v) => Number.parseInt(v, 10)));
      return e.and([e("x.state", "in", UNMOVED_STATES), e("x.updated_at", "<", new Date(Date.now() - hours * 3_600_000).toISOString())]);
    }
    // GitHub's last update, as ISO text in UTC: each value is a half-open range of days; an item never read from GitHub matches none.
    case "updated": return any(vs.map((v) => {
      const { gte, lt } = updatedRange(v);
      return e.and([e("x.gh_updated", "is not", null), ...(gte ? [e("x.gh_updated", ">=", gte)] : []), ...(lt ? [e("x.gh_updated", "<", lt)] : [])]);
    }));
    case "items": {
      // A written owner must be the tracked repo's owner; an item of another owner's repo of the same name matches nothing.
      const refs = vs.flatMap((v) => {
        const i = itemOfValue(v);
        return i && (!i.owner || ownedBy(i.repo, i.owner)) ? [[i.repo, i.number] as const] : [];
      });
      return kx.refIn(db, "x", refs);
    }
    case "has": return any(vs.map((v): Expression<SqlBool> => {
      switch (v) {
        case "pr": return e("x.linked", "is not", null);
        case "label": return e(e.fn.coalesce("x.labels", e.val("[]")), "not in", ["[]", ""]);
        case "priority": return e("x.priority", "is not", null);
        case "area": return e("x.area", "is not", null);
        case "kind": return e("x.classified", "is not", null);
        case "discord": return e("x.discord", ">", 0);
        default: return maintainerReplied(db, eb);
      }
    }));
    case "flag": {
      const parts = vs.map((v): Expression<SqlBool> | null => {
        switch (v) {
          case "draft": return e.and([e("x.kind", "=", "pr"), e("x.gh_state", "=", "OPEN"), e("x.is_draft", "=", 1)]);
          case "ready": return e.and([e("x.kind", "=", "pr"), e("x.gh_state", "=", "OPEN"), e.or([e("x.is_draft", "is", null), e("x.is_draft", "!=", 1)])]);
          case "outside": return e("x.outside", "=", 1);
          case "mine": return mine(db, eb, r.login);
          case "asked": return r.login ? asks(db, eb, r.login) : (eb.lit(false) as unknown as Expression<SqlBool>);
          case "approved": return e("x.approved_by", "is not", null);
          case "duplicate": return isDuplicateClose(db, eb, "x.repo", "x.number");
          case "outside-held": return heldExpr(eb, "x.repo", "x.number");
          // A wait the item has been in for more than a day: the new core's waits name what ends them, so a long one is the one to look at.
          case "stuck": return e.and([e("x.state", "=", "waiting"), e("x.updated_at", "<", new Date(Date.now() - 86_400_000).toISOString())]);
          case "security": return eb.and([hasSecurityVerdict(db, eb, "x.repo", "x.number"), eb.not(quietPrExpr(eb, "x.repo", "x.number"))]);
          default: return null;
        }
      });
      return parts.some((p) => p === null) ? null : eb.and(parts as Expression<SqlBool>[]);
    }
  }
}

/** The terms of `q` that the new core can apply, and the ones it cannot (in the query's own words). */
export function coreTerms(q: Pick<ItemQuery, "terms">): { terms: QueryTerm[]; unknown: string[] } {
  const terms: QueryTerm[] = [];
  const unknown: string[] = [];
  for (const t of q.terms) {
    if (t.key === "flag" && t.values.includes("stale")) unknown.push(`${t.not ? "-" : ""}is:${t.values.join(",")}`);
    else terms.push(t);
  }
  return { terms, unknown };
}

/** Every applicable term and the numbers of `q` as conditions on `x`. */
export function coreConds(db: Db, eb: kx.AnyEb, r: QueryReader, q: Pick<ItemQuery, "terms" | "numbers">): Expression<SqlBool>[] {
  const out: Expression<SqlBool>[] = [];
  for (const t of q.terms) {
    const c = termExpr(db, eb, r, t);
    if (c) out.push(t.not ? eb.not(c) : c);
  }
  if (q.numbers.length) out.push((eb as any)("x.number", "in", q.numbers));
  return out;
}

/**
 * The order of `sort` on `x`, then repo and number, so pages never overlap. `updated` is the latest state change of the row,
 * `activity` GitHub's last update of the item.
 */
export function coreOrder(b: any, sort: ItemQuery["sort"]): any {
  const dir = sort.asc ? "asc" : "desc";
  const nz = (c: string) => (eb: any) => eb.fn.coalesce(c, eb.val(""));
  switch (sort.by) {
    case "created": b = b.orderBy(nz("x.gh_created"), dir); break;
    case "activity": b = b.orderBy(nz("x.gh_updated"), dir); break;
    case "comments": b = b.orderBy((eb: any) => eb(eb.ref("x.comments"), "+", eb.ref("x.reactions")), dir).orderBy("x.updated_at", "desc"); break;
    case "discord": b = b.orderBy("x.discord", dir).orderBy("x.updated_at", "desc"); break;
    case "priority": b = b.orderBy("x.weight", dir).orderBy((eb: any) => eb.fn.coalesce("x.score", eb.lit(-1)), dir).orderBy("x.updated_at", "desc"); break;
    default: b = b.orderBy("x.updated_at", dir);
  }
  return b.orderBy("x.repo").orderBy("x.number", "desc");
}

/** How many items of `repos` match each preset, in one statement. */
export async function countCorePresets(db: Db, repos: readonly string[], r: QueryReader, presets: readonly { id: string; query: ItemQuery }[]): Promise<Record<string, number>> {
  if (!repos.length || !presets.length) return Object.fromEntries(presets.map((p) => [p.id, 0]));
  const k = queryDb(db).k as any;
  const st = k.selectFrom(coreFacts(db, repos, r).as("x")).select((eb: any) => presets.map((p, n) => {
    const c = coreConds(db, eb, r, { terms: coreTerms(p.query).terms, numbers: p.query.numbers });
    return eb.fn.sum(eb.case().when(c.length ? eb.and(c) : eb.lit(true)).then(1).else(0).end()).as(`p${n}`);
  }));
  const row = (await queryDb(db).get(st)) as Record<string, unknown> | undefined;
  return Object.fromEntries(presets.map((p, n) => [p.id, Number(row?.[`p${n}`] ?? 0)]));
}

/** The facts a list row shows beside its title (src/dash/api/v2/shapes.ts RowFacts), before the reader's veil. */
export type RowFactsData = {
  priority: string | null; size: string | null; ci: "green" | "red" | "pending" | null; comments: number; reactions: number; discord: number;
  linked: number | null; labels: string[]; team: boolean; asksYou: boolean; waitsForRunner: boolean; duplicate: boolean;
};

const CI_NAMES: [string, RowFactsData["ci"]][] = [["SUCCESS", "green"], ["FAILURE", "red"], ["ERROR", "red"], ["PENDING", "pending"], ["EXPECTED", "pending"]];

function labelNames(text: unknown): string[] {
  try {
    const v = JSON.parse(String(text ?? "[]")) as unknown;
    return Array.isArray(v) ? v.map((l) => (typeof l === "string" ? l : (l as { name?: unknown })?.name)).filter((n): n is string => typeof n === "string") : [];
  } catch {
    return [];
  }
}

/** The row facts of `items` as the reader sees them, in one statement for the whole page. */
export async function loadRowFacts(db: Db, items: readonly { repo: string; number: number }[], r: QueryReader): Promise<Map<string, RowFactsData>> {
  const out = new Map<string, RowFactsData>();
  if (!items.length) return out;
  const repos = [...new Set(items.map((i) => i.repo))];
  const pairs = items.map((i) => [i.repo, i.number] as const);
  const k = queryDb(db).k as any;
  const st = k.selectFrom(coreFacts(db, repos, r, () => [kx.tupleIn(db, ["s.repo", "s.number"], pairs, ["text", "bigint"])]).as("x")).select((eb: any) => [
    "x.repo", "x.number", "x.priority", "x.size", "x.ci_state", "x.comments", "x.reactions", "x.discord", "x.linked", "x.labels", "x.author", "x.outside", "x.state", "x.wait_kind",
    eb.case().when(r.login ? asks(db, eb, r.login) : eb.lit(false)).then(1).else(0).end().as("asks_you"),
    eb.case().when(isDuplicateClose(db, eb, "x.repo", "x.number")).then(1).else(0).end().as("dup"),
  ]);
  for (const row of (await queryDb(db).all(st)) as Record<string, unknown>[]) {
    out.set(`${row.repo}#${row.number}`, {
      priority: (row.priority as string | null) ?? null, size: (row.size as string | null) ?? null,
      ci: CI_NAMES.find(([n]) => n === row.ci_state)?.[1] ?? null,
      comments: Number(row.comments ?? 0), reactions: Number(row.reactions ?? 0), discord: Number(row.discord ?? 0),
      linked: row.linked == null ? null : Number(row.linked), labels: labelNames(row.labels),
      team: row.author != null && Number(row.outside) === 0, asksYou: Number(row.asks_you) === 1,
      waitsForRunner: row.state === "waiting" && row.wait_kind === "runner", duplicate: Number(row.dup) === 1,
    });
  }
  return out;
}
