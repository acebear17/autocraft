// A repo's items in large pages, for a maintainer's own dashboard (MCP export_items): every open item, and those closed or merged
// since a time, each with the Items row and the mirror facts a dashboard shows beside it. It reads AutoCraft's own tables only, in
// a few statements per page, and veils each row as the Items list does.
import { prIssueRefs } from "../../../core/open-prs.ts";
import { loadMentionsOfItems } from "../../../data/discord/index.ts";
import { loadItemRows } from "../../../data/item/index.ts";
import { loadItems } from "../../../data/mirror/index.ts";
import { loadCards, loadExportPage, type ExportPageRow } from "../../../data/views/core-items.ts";
import { loadRowFacts, type RowFactsData } from "../../../data/views/core-query.ts";
import type { ItemKey, WaitKind } from "../../../item/contract.ts";
import { views } from "../../../item/view.ts";
import type { Db } from "../../../db/index.ts";
import type { Req } from "../../types.ts";
import { discordKeys } from "../discord.ts";
import { needVisible } from "../visible.ts";
import { reader, refOf, veilRow, veiled } from "./common.ts";
import type { ItemsRow } from "./shapes.ts";

/** Rows per export page. */
export const EXPORT_PAGE = 1000;
/** Items per row-facts statement. */
const FACTS_CHUNK = 500;

/** The facts of one exported item beyond its Items row; blank for a veiled row. */
export type ExportExtra = {
  /** The kind of wait of a waiting item (author, runner, ci, ...). */
  wait: WaitKind | null;
  /** A pull request's mergeability as GitHub last reported it (MERGEABLE, CONFLICTING, UNKNOWN); null for an issue. */
  mergeable: string | null;
  /** The issues a pull request closes (closing links and closing keywords), and the other issues its text mentions, as repo#n. A number from the text counts only when the mirror has it as an issue. */
  closingIssues: string[]; linkedIssues: string[];
  /** When the newest Discord mention was posted; null without one, or when this process cannot open the mentions. */
  discordLastAt: string | null;
  closedAt: string | null; mergedAt: string | null;
};

export type ExportEntry = { row: ItemsRow; hidden: boolean; extra: ExportExtra };

const BLANK: ExportExtra = { wait: null, mergeable: null, closingIssues: [], linkedIssues: [], discordLastAt: null, closedAt: null, mergedAt: null };

/** A page of `repo`'s export after item number `after` (0 for the first page); 404 unless the reader may see the repo. */
export async function exportPage(db: Db, req: Req, o: { repo: string; since: string | null; after: number }): Promise<{ entries: ExportEntry[]; next: string | null }> {
  await needVisible(db, req, o.repo);
  const r = await reader(db, req);
  const quiet = [...r.quiet].flatMap((ref) => (ref.startsWith(`${o.repo}#`) ? [Number(ref.slice(o.repo.length + 1))] : []));
  const page = await loadExportPage(db, { repo: o.repo, since: o.since, quiet, after: o.after, limit: EXPORT_PAGE });
  const keys: ItemKey[] = page.rows.map((x) => ({ repo: o.repo, number: x.number }));
  const open = keys.filter((k) => !veiled(r, k));
  const who = { login: req.user.login ?? null, staff: r.staff };
  const sealed = discordKeys();
  const prRefs = new Map(page.rows.filter((x) => x.kind === "pr" && !veiled(r, { repo: o.repo, number: x.number }))
    .map((x) => [x.number, prIssueRefs({ closing_issues: x.closingIssues, text_refs: x.textRefs, title: x.title, body: x.body })]));
  // "#n" in a text may be a pull request or no reference at all: one read gives the kinds of every number the page names.
  const named = [...new Set([...prRefs.values()].flatMap((x) => [...x.closes, ...x.mentions]))].filter((n) => Number.isSafeInteger(n));
  const chunks: ItemKey[][] = [];
  for (let i = 0; i < keys.length; i += FACTS_CHUNK) chunks.push(keys.slice(i, i + FACTS_CHUNK));
  const [states, cards, factParts, mentions, kinds] = await Promise.all([
    loadItemRows(db, keys), loadCards(db, keys), Promise.all(chunks.map((c) => loadRowFacts(db, c, who))),
    sealed && open.length ? loadMentionsOfItems(db, open.map(refOf)) : Promise.resolve(null),
    loadItems(db, named.map((number) => ({ repo: o.repo, number })), "ref"),
  ]);
  const vs = await views(db, keys, { history: false }, states);
  const facts = new Map<string, RowFactsData>(factParts.flatMap((m) => [...m]));
  const byNumber = new Map<number, ExportPageRow>(page.rows.map((x) => [x.number, x]));
  const entries: ExportEntry[] = [];
  for (const item of keys) {
    const ref = refOf(item);
    const v = vs.get(ref);
    if (!v) continue;
    const row = veilRow(r, { v, card: cards.get(ref), facts: facts.get(ref) });
    if (veiled(r, item)) {
      entries.push({ row, hidden: true, extra: BLANK });
      continue;
    }
    const m = byNumber.get(item.number)!;
    const refs = prRefs.get(item.number);
    // GitHub's closing links are issues of this repo, mirrored or not.
    const links = prIssueRefs({ closing_issues: m.closingIssues, text_refs: "[[],[]]", title: null, body: null }).closes;
    const isIssue = (n: number) => links.has(n) || kinds.get(`${o.repo}#${n}`)?.kind === "issue";
    const closes = [...(refs?.closes ?? [])].filter(isIssue);
    let last: string | null = null;
    for (const s of mentions?.get(ref) ?? []) {
      const at = sealed?.open(s.sealed, s.msgHash)?.at ?? null;
      if (at && (last === null || at > last)) last = at;
    }
    entries.push({
      row, hidden: false,
      extra: {
        wait: states.get(ref)?.wait?.kind ?? null,
        mergeable: m.kind === "pr" ? m.mergeable : null,
        closingIssues: closes.map((n) => `${o.repo}#${n}`),
        linkedIssues: (refs?.mentions ?? []).filter((n) => !refs?.closes.has(n) && n !== item.number && isIssue(n)).map((n) => `${o.repo}#${n}`),
        discordLastAt: last, closedAt: m.closedAt, mergedAt: m.mergedAt,
      },
    });
  }
  return { entries, next: page.next };
}
