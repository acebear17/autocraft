// reads: item_state, tasks, task_runs, mirror.items, mirror.pr_checks (and the browse facts of core-query.ts)
// Read models for the dashboard pages of the new core (design 8.3): the item list and its counts, a login's inbox, delayed waits,
// per-repo counts and the task board. The state sentence itself comes from view() (src/item/view.ts); these only pick which items.
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { labelOf } from "../../item/view.ts";
import type { ItemKey, ItemKind, ItemRow, ViewLabel } from "../../item/contract.ts";
import type { Task, TaskRun } from "../../task/contract.ts";
import { loadItems } from "../mirror/index.ts";
import { loadRun, loadTask } from "../task/index.ts";
import type { ItemQuery } from "../../core/item-query.ts";
import { coreConds, coreFacts, coreOrder, type QueryReader } from "./core-query.ts";

export const VIEW_LABELS: readonly ViewLabel[] = ["Not started", "Working", "Waiting for author", "Waiting", "Needs answer", "On hold", "Backlog", "Merged", "Closed"];

export const emptyCounts = (): Record<ViewLabel, number> => Object.fromEntries(VIEW_LABELS.map((l) => [l, 0])) as Record<ViewLabel, number>;

/** The mirror's card for each item: title, author, url, state, draft, times. */
export type ItemCardFacts = { title: string; author: string | null; url: string | null; githubState: string; draft: boolean; createdAt: string | null; updatedAt: string | null; /** The mirror head of a pull request; null for an issue. */ head: string | null };

export async function loadCards(db: Db, items: ItemKey[]): Promise<Map<string, ItemCardFacts>> {
  const out = new Map<string, ItemCardFacts>();
  if (!items.length) return out;
  const keys = items.map((i) => ({ repo: i.repo, number: i.number }));
  const [cards, prs] = await Promise.all([loadItems(db, keys, "card"), loadItems(db, keys, "pr")]);
  for (const c of cards.values()) {
    out.set(`${c.repo}#${c.number}`, { head: c.kind === "pr" ? prs.get(`${c.repo}#${c.number}`)?.head_oid ?? null : null, title: c.title ?? "", author: c.author ?? null, url: c.url ?? null, githubState: String(c.state), draft: Number(c.is_draft) === 1, createdAt: c.created_at ?? null, updatedAt: c.updated_at ?? null });
  }
  return out;
}

/** The SQL condition of a label, over item_state columns (unqualified: item_state itself, or the browse table `x`). */
function labelCond(eb: kx.AnyEb, label: ViewLabel) {
  switch (label) {
    case "Not started": return eb.and([eb("state", "=", "idle"), eb("goal", "is", null)]);
    case "Working": return eb("state", "=", "working");
    case "Waiting for author": return eb.and([eb("state", "=", "waiting"), eb("wait_kind", "=", "author")]);
    case "Waiting": return eb.or([eb.and([eb("state", "=", "idle"), eb("goal", "is not", null)]), eb.and([eb("state", "=", "waiting"), eb.or([eb("wait_kind", "is", null), eb("wait_kind", "!=", "author")])])]);
    case "Needs answer": return eb("state", "=", "asking");
    case "On hold": return eb.and([eb("state", "=", "parked"), eb.or([eb("parked_kind", "is", null), eb("parked_kind", "!=", "backlog")])]);
    case "Backlog": return eb.and([eb("state", "=", "parked"), eb("parked_kind", "=", "backlog")]);
    case "Merged": return eb("state", "=", "merged");
    case "Closed": return eb("state", "=", "closed");
  }
}

export type CoreListFilter = {
  /** The repos the reader may see. */
  repos: readonly string[];
  label?: ViewLabel;
  kind?: ItemKind;
  /** Items this login started or approved. */
  mine?: string;
  /** Only these items (the item references of a search). */
  only?: readonly ItemKey[];
  /** Items whose mirror title contains this text, ignoring ASCII case. */
  title?: string;
  /** The search's qualifiers and `#n` numbers (src/core/item-query.ts), already narrowed by `coreTerms`; its sort orders the page. */
  query?: Pick<ItemQuery, "terms" | "numbers" | "sort">;
  /** Who reads, for `is:mine`, `is:asked` and the priority they may see. */
  reader?: QueryReader;
  /** The cursor `loadCoreList` returned: after an item in the default order, or an offset in any other. */
  cursor?: string;
  limit: number;
};

/**
 * One page of item keys. The default order is the most recent state change first (`updated_at` desc, repo, number desc) and
 * pages by key; another sort of the query pages by offset. `next` is the cursor for the following page, or null.
 */
export async function loadCoreList(db: Db, f: CoreListFilter): Promise<{ items: ItemKey[]; next: string | null }> {
  if (!f.repos.length) return { items: [], next: null };
  const q = queryDb(db);
  const r = f.reader ?? { login: null, staff: false };
  const sort = f.query?.sort ?? { by: "updated" as const, asc: false };
  const keyed = sort.by === "updated" && !sort.asc;
  const title = f.title ? `%${kx.likeEscape(f.title)}%` : null;
  const x = coreFacts(db, f.repos, r, (eb) => (title ? [kx.like(db, "i.title", eb.val(title), "\\")] : []));
  let sel = (q.k as any).selectFrom(x.as("x")).select(["x.repo", "x.number", "x.updated_at"]);
  if (f.kind) sel = sel.where("x.kind", "=", f.kind);
  if (f.label) sel = sel.where((eb: kx.AnyEb) => labelCond(eb, f.label as ViewLabel));
  if (f.mine) sel = sel.where((eb: kx.AnyEb) => eb.or([eb("x.started_by", "=", f.mine as string), eb("x.approved_by", "=", f.mine as string)]));
  if (f.only) sel = sel.where(kx.tupleIn(db, ["x.repo", "x.number"], f.only.map((i) => [i.repo, i.number]), ["text", "bigint"]));
  if (f.query) {
    const query = f.query;
    sel = sel.where((eb: kx.AnyEb) => { const c = coreConds(db, eb, r, query); return c.length ? eb.and(c) : eb.lit(true); });
  }
  const cur = f.cursor ? parseCursor(f.cursor) : null;
  if (cur && "at" in cur && keyed) {
    sel = sel.where((eb: kx.AnyEb) => eb.or([
      eb("x.updated_at", "<", cur.at),
      eb.and([eb("x.updated_at", "=", cur.at), eb("x.repo", ">", cur.repo)]),
      eb.and([eb("x.updated_at", "=", cur.at), eb("x.repo", "=", cur.repo), eb("x.number", "<", cur.number)]),
    ]));
  }
  const offset = cur && "offset" in cur && !keyed ? cur.offset : 0;
  const rows: { repo: string; number: number; updated_at: string }[] = await q.all(coreOrder(sel, sort).limit(f.limit + 1).offset(offset));
  const page = rows.slice(0, f.limit);
  const last = page[page.length - 1];
  const more = rows.length > f.limit && last;
  return {
    items: page.map((row) => ({ repo: row.repo, number: Number(row.number) })),
    next: !more ? null : keyed ? JSON.stringify({ at: last.updated_at, repo: last.repo, number: Number(last.number) }) : JSON.stringify({ offset: offset + f.limit }),
  };
}

function parseCursor(s: string): { at: string; repo: string; number: number } | { offset: number } | null {
  try {
    const c = JSON.parse(s) as { at?: unknown; repo?: unknown; number?: unknown; offset?: unknown };
    if (typeof c.offset === "number" && Number.isInteger(c.offset) && c.offset >= 0) return { offset: c.offset };
    return typeof c.at === "string" && typeof c.repo === "string" && typeof c.number === "number" ? { at: c.at, repo: c.repo, number: c.number } : null;
  } catch {
    return null;
  }
}

/**
 * One row of a repo's export page: the mirror columns beside what views, cards and row facts give. `title` and `body` are only
 * filled for a pull request whose `text_refs` is not stored, so its references can be read from the text.
 */
export type ExportPageRow = {
  number: number; kind: ItemKind; mergeable: string | null; closingIssues: string | null; textRefs: string | null; title: string | null; body: string | null;
  closedAt: string | null; mergedAt: string | null;
};

/**
 * One page of `repo`'s items for an export, by number after `after`: every item whose mirror state is OPEN, and with `since`
 * also those closed or merged at or after it (ISO text), but none of `quiet` (PRs veiled for the reader: being picked by `since`
 * would tell when they closed). Items without a mirror row are left out: their state is unknown. One statement; `next` is the
 * number to page after, or null on the last page. A pull request's mergeability is the checks row's known value at the mirror
 * head, else the mirror's.
 */
export async function loadExportPage(db: Db, f: { repo: string; since: string | null; quiet: readonly number[]; after: number; limit: number }): Promise<{ rows: ExportPageRow[]; next: string | null }> {
  const q = queryDb(db);
  // Compared without the `Z`: AutoCraft's own stamps carry milliseconds, and "…:00.400Z" sorts before "…:00Z".
  const since = f.since?.replace(/Z$/, "") ?? null;
  const st = q.k.selectFrom("main.item_state as s")
    .innerJoin("main.items as i", (j) => j.onRef("i.repo", "=", "s.repo").onRef("i.number", "=", "s.number"))
    .leftJoin("main.pr_checks as pc", (j) => j.onRef("pc.repo", "=", "s.repo").onRef("pc.number", "=", "s.number"))
    .where("s.repo", "=", f.repo).where("s.number", ">", f.after)
    .where((eb) => eb.or([eb("i.state", "=", "OPEN"), ...(since === null ? [] : [eb.and([
      // A local close may have no time yet, as in mirror.listMentioning.
      eb(eb.fn.coalesce("i.closed_at", "i.merged_at", "i.updated_at"), ">=", since),
      kx.inList(db, "s.number", f.quiet, "bigint", true),
    ])])]))
    .select((eb) => {
      const needsText = eb.and([eb("s.kind", "=", "pr"), eb("i.text_refs", "is", null)]);
      return [
        "s.number", "s.kind", "i.closing_issues", "i.text_refs", "i.closed_at", "i.merged_at",
        eb.case().when(needsText).then(eb.ref("i.title")).end().as("title"),
        eb.case().when(needsText).then(eb.ref("i.body")).end().as("body"),
        eb.case().when(eb.and([eb("pc.head_oid", "=", eb.ref("i.head_oid")), eb("pc.mergeable", "in", ["CONFLICTING", "MERGEABLE"])])).then(eb.ref("pc.mergeable"))
          .else(eb.ref("i.mergeable")).end().as("mergeable"),
      ];
    })
    .orderBy("s.number").limit(f.limit + 1);
  const got = await q.all(st, { label: "views.loadExportPage" });
  const rows = got.slice(0, f.limit).map((r): ExportPageRow => ({
    number: Number(r.number), kind: r.kind as ItemKind, mergeable: r.mergeable ?? null, closingIssues: r.closing_issues ?? null,
    textRefs: r.text_refs ?? null, title: r.title ?? null, body: r.body ?? null, closedAt: r.closed_at ?? null, mergedAt: r.merged_at ?? null,
  }));
  const last = rows[rows.length - 1];
  return { rows, next: got.length > f.limit && last ? String(last.number) : null };
}

/** Items per label over the repos; the label comes from the same function as the row's view. */
export async function loadLabelCounts(db: Db, repos: readonly string[]): Promise<Record<ViewLabel, number>> {
  const counts = emptyCounts();
  if (!repos.length) return counts;
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("item_state").select(["state", "goal", "wait_kind", "parked_kind"]).select((eb) => eb.fn.countAll().as("n"))
    .where(kx.inList(db, "repo", [...repos])).groupBy(["state", "goal", "wait_kind", "parked_kind"]));
  for (const r of rows) {
    const row = { state: r.state, goal: r.goal, wait: r.wait_kind ? { kind: r.wait_kind } : null, parked: r.parked_kind ? { kind: r.parked_kind } : null } as unknown as ItemRow;
    counts[labelOf(row)] += Number(r.n);
  }
  return counts;
}

/** Items per repo and state, for the Home page. */
export async function loadRepoCounts(db: Db, repos: readonly string[]): Promise<{ repo: string; state: string; n: number }[]> {
  if (!repos.length) return [];
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("item_state").select(["repo", "state"]).select((eb) => eb.fn.countAll().as("n"))
    .where(kx.inList(db, "repo", [...repos])).where(kx.inList(db, "state", ["idle", "working", "waiting", "asking"])).groupBy(["repo", "state"]));
  return rows.map((r) => ({ repo: r.repo as string, state: r.state as string, n: Number(r.n) }));
}

/** Waiting items, oldest wait first: the caller keeps those whose view says `delayed`. */
export async function loadWaitingItems(db: Db, repos: readonly string[], limit: number): Promise<ItemKey[]> {
  if (!repos.length) return [];
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("item_state").select(["repo", "number"]).where(kx.inList(db, "repo", [...repos])).where("state", "=", "waiting")
    .orderBy("wait_since").limit(limit));
  return rows.map((r) => ({ repo: r.repo as string, number: Number(r.number) }));
}

/** Open questions whose inbox holds `login`, oldest first. */
export async function loadInboxItems(db: Db, repos: readonly string[], login: string, limit: number): Promise<ItemKey[]> {
  if (!repos.length) return [];
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("questions").select(["repo", "number", "inbox", "id"]).where("state", "=", "open").where(kx.inList(db, "repo", [...repos])).orderBy("id"));
  const out: ItemKey[] = [];
  for (const r of rows) {
    let inbox: unknown;
    try { inbox = JSON.parse(r.inbox as string); } catch { inbox = []; }
    if (Array.isArray(inbox) && inbox.includes(login)) out.push({ repo: r.repo as string, number: Number(r.number) });
    if (out.length >= limit) break;
  }
  return out;
}

/** Tasks in flight: queued and running, oldest first. */
export async function loadLiveTasks(db: Db, repos: readonly string[], limit: number): Promise<Task[]> {
  if (!repos.length) return [];
  const q = queryDb(db);
  const ids = await q.all(q.k.selectFrom("tasks").select("id").where(kx.inList(db, "repo", [...repos])).where("state", "in", ["queued", "running"]).orderBy("created_at").orderBy("id").limit(limit));
  return loadTasks(db, ids.map((r) => Number(r.id)));
}

/** The newest ended tasks. */
export async function loadRecentTasks(db: Db, repos: readonly string[], limit: number): Promise<Task[]> {
  if (!repos.length) return [];
  const q = queryDb(db);
  const ids = await q.all(q.k.selectFrom("tasks").select("id").where(kx.inList(db, "repo", [...repos])).where("state", "in", ["done", "cancelled"]).orderBy("id", "desc").limit(limit));
  return loadTasks(db, ids.map((r) => Number(r.id)));
}

async function loadTasks(db: Db, ids: number[]): Promise<Task[]> {
  const tasks = await Promise.all(ids.map((id) => loadTask(db, id)));
  return tasks.filter((t): t is Task => t !== null);
}

/** The newest run of each task, by task id. */
export async function loadLatestRuns(db: Db, taskIds: number[]): Promise<Map<number, TaskRun>> {
  const out = new Map<number, TaskRun>();
  if (!taskIds.length) return out;
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("task_runs").select(["task_id"]).select((eb) => eb.fn.max("id").as("run")).where(kx.inList(db, "task_id", taskIds, "bigint")).groupBy("task_id"));
  const runs = await Promise.all(rows.map((r) => loadRun(db, Number(r.run))));
  for (const r of runs) if (r) out.set(r.taskId, r);
  return out;
}

/** Cost of each runner's runs claimed since `since`: the reported costs, and the turns that reported none. */
export async function loadRunnerCosts(db: Db, since: string): Promise<Map<string, { cost: number; costUnreported: number }>> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("task_runs").select(["runner_login"]).select((eb) => [eb.fn.sum("cost").as("cost"), eb.fn.sum("cost_unreported").as("unreported")])
    .where("claimed_at", ">=", since).where("runner_login", "is not", null).groupBy("runner_login"));
  return new Map(rows.map((r) => [r.runner_login as string, { cost: Number(r.cost), costUnreported: Number(r.unreported ?? 0) }]));
}
