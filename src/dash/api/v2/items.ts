// The Items list on the new core: rows from view(), counts per label and per named search. GET /api/v2/items?label=&repo=&kind=&mine=1&q=&cursor=&limit=
// `q` is the Items search grammar (src/core/item-query.ts): its qualifiers filter and sort, its words match titles, and item
// references in it (refs or GitHub links) make the list exactly those items.
import { forReader, parseItemQuery, PRESETS, type ItemQuery, type QueryKey } from "../../../core/item-query.ts";
import { loadCards, loadCoreList, loadLabelCounts, VIEW_LABELS } from "../../../data/views/core-items.ts";
import { coreTerms, countCorePresets, loadRowFacts } from "../../../data/views/core-query.ts";
import { refsIn } from "../../../commands/read.ts";
import type { ItemKey, ItemKind, ViewLabel } from "../../../item/contract.ts";
import { views } from "../../../item/view.ts";
import { HttpError } from "../../server/util.ts";
import type { Req } from "../../types.ts";
import { visibleRepos } from "../visible.ts";
import type { Db } from "../../../db/index.ts";
import { reader, refOf, veilRow, veiled } from "./common.ts";
import type { ItemsResponse, ItemsRow } from "./shapes.ts";

const PAGE = 50;
/** Qualifiers that say nothing a veiled row hides. */
const VEIL_SAFE: readonly QueryKey[] = ["type", "state", "repo", "items"];
const MAX_PAGE = 200;
/** The longest search text; a pasted list of items fits. */
const Q_MAX = 6000;

/**
 * The search text as a filter: the items it names, resolved against the repos the reader sees (a bare `name` matches every
 * visible `owner/name`), or, when it names none, the text a title contains.
 */
export function searchOf(text: string, repos: readonly string[], repo: string | null): { only: ItemKey[] } | { title: string } | null {
  const q = text.trim();
  if (!q) return null;
  const refs = refsIn(q, repo ?? undefined);
  if (!refs.length) return { title: q };
  const only: ItemKey[] = [];
  for (const r of refs) {
    const want = r.repo.toLowerCase();
    for (const v of repos) {
      const name = v.toLowerCase();
      if (name === want || (!want.includes("/") && name.slice(name.indexOf("/") + 1) === want)) only.push({ repo: v, number: r.number });
    }
  }
  return { only };
}

/** A token that is a qualifier (`key:value`, maybe negated) and not a link. */
const isQualifier = (tok: string) => {
  const body = tok.startsWith("-") ? tok.slice(1) : tok;
  return body.indexOf(":") > 0 && !body.startsWith('"') && !/^https?:/i.test(body);
};

/**
 * The search `text` as the reader may apply it: the qualifiers, `#n` numbers and sort (terms the reader may not use, or the new
 * core cannot apply, are in `unknown`), and the filter of its other words. A text that names items is a pasted list: its
 * qualifiers still apply, its other words do not.
 */
export function readSearch(text: string, repos: readonly string[], repo: string | null, staff: boolean): { query: ItemQuery; search: ReturnType<typeof searchOf>; unknown: string[] } {
  const named = searchOf(text, repos, repo);
  if (named && "only" in named) {
    const quals = text.split(/\s+/).filter(isQualifier).join(" ");
    const q = forReader(parseItemQuery(quals), staff);
    const core = coreTerms(q);
    return { query: { ...q, terms: core.terms, numbers: [], text: "" }, search: named, unknown: [...q.unknown, ...core.unknown] };
  }
  const q = forReader(parseItemQuery(text), staff);
  const core = coreTerms(q);
  return { query: { ...q, terms: core.terms }, search: searchOf(q.text, repos, repo), unknown: [...q.unknown, ...core.unknown] };
}

function labelParam(s: string | null): ViewLabel | undefined {
  if (!s) return undefined;
  if (!(VIEW_LABELS as readonly string[]).includes(s)) throw new HttpError(400, `unknown label ${s}`);
  return s as ViewLabel;
}

export async function list(db: Db, req: Req): Promise<ItemsResponse> {
  const q = req.query;
  const kind = q.get("kind");
  if (kind && kind !== "pr" && kind !== "issue") throw new HttpError(400, "kind is pr or issue");
  const limitText = q.get("limit");
  const limit = limitText ? Math.min(MAX_PAGE, Math.max(1, Number(limitText) || PAGE)) : PAGE;
  const all = await visibleRepos(db, req);
  const repo = q.get("repo");
  const repos = repo ? all.filter((r) => r === repo) : all;
  const text = q.get("q") ?? "";
  if (text.length > Q_MAX) throw new HttpError(400, `q is longer than ${Q_MAX} characters`);
  const r = await reader(db, req);
  const { query, search, unknown } = readSearch(text, repos, repo, r.staff);
  const who = { login: req.user.login ?? null, staff: r.staff };
  const page = await loadCoreList(db, {
    repos, label: labelParam(q.get("label")), kind: (kind as ItemKind | null) ?? undefined, mine: q.get("mine") === "1" ? req.user.login : undefined, cursor: q.get("cursor") ?? undefined, limit,
    query, reader: who, ...search,
  });
  const presetQueries = PRESETS.map((p) => ({ id: p.id, query: forReader(parseItemQuery(p.query), r.staff) }));
  const [vs, cards, counts, presets, facts] = await Promise.all([
    views(db, page.items), loadCards(db, page.items), loadLabelCounts(db, all), countCorePresets(db, all, who, presetQueries), loadRowFacts(db, page.items, who),
  ]);
  const probes = query.terms.some((t) => !VEIL_SAFE.includes(t.key));
  const rows: ItemsRow[] = [];
  for (const item of page.items) {
    const v = vs.get(refOf(item));
    if (!v) continue;
    // A veiled row shows no title or facts, so a search by them must not find it either.
    if (veiled(r, item) && ((search && "title" in search) || probes)) continue;
    rows.push(veilRow(r, { v, card: cards.get(refOf(item)), facts: facts.get(refOf(item)) }));
  }
  return { rows, counts, presets, unknown, repos: all, next: page.next };
}
