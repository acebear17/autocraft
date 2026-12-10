// The Items URLs (design: Items, URLs): `/items?q=…` is the list, `&open=repo/number` the item beside it, `/items/repo/number` the
// item's full page. The list's last search is kept for the session, so Show list on a full page returns to it.
import type { ItemKey } from "../../../api/v2";
import { readableQuery, shortRepo } from "../../../lib/links";

/** `repo/number`, the form of `open=` and of a row's `data-item`. */
export const openKey = (k: ItemKey): string => `${shortRepo(k.repo)}/${k.number}`;

/** The item `open=` names: `repo/number`, or the older `repo#number`. */
export function openOf(v: string | null): ItemKey | null {
  const m = /^(.+)[/#](\d+)$/.exec(v ?? "");
  return m ? { repo: m[1]!, number: Number(m[2]) } : null;
}

/** The item pane's own parameters: they belong to the open item and go when another item opens or the item closes. */
const PANE_PARAMS = new Set(["open", "tab", "event"]);

/**
 * A query string with readable values (`q=is:open+label:bug&open=photocraft/12031`), `open` set to `item` or left out. The
 * pane's tab and event stay only while `item` is the item already open.
 */
export function searchOf(params: URLSearchParams, item: ItemKey | null): string {
  const was = openOf(params.get("open"));
  const same = !!item && !!was && shortRepo(was.repo) === shortRepo(item.repo) && was.number === item.number;
  const parts: string[] = [];
  for (const [k, v] of params) if (k === "open" ? false : !PANE_PARAMS.has(k) || same) parts.push(`${encodeURIComponent(k)}=${readableQuery(v)}`);
  if (item) parts.push(`open=${encodeURIComponent(shortRepo(item.repo))}/${item.number}`);
  return parts.length ? `?${parts.join("&")}` : "";
}

const KEY = "autocraft:items-search";
let last: string | null = null;

/** Keeps the list's search (without the pane's parameters) for Show list. */
export function rememberSearch(params: URLSearchParams): void {
  const s = searchOf(params, null);
  if (s === last) return;
  last = s;
  try {
    sessionStorage.setItem(KEY, s);
  } catch {
    /* storage blocked: kept for this page only */
  }
}

/** The list with the last search, and `item` open beside it when given. */
export function listHref(item: ItemKey | null): string {
  if (last === null) {
    try {
      last = sessionStorage.getItem(KEY);
    } catch {
      last = null;
    }
  }
  return `/items${searchOf(new URLSearchParams(last ?? ""), item)}`;
}
