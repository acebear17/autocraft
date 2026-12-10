// The list side of the Items page: a filtered list of items, each with its row facts and state sentence. The search box takes
// words and qualifiers (src/core/item-query.ts), kept in the URL as `q`; staff pick between the quick views (Needs you, Mine, All),
// the Filters panel holds the common searches and changes one qualifier each, and the active qualifiers show as removable chips.
// Pasted text only filters; a command goes to the ticked rows through the same request call as everywhere, from the command bar
// that shows while rows are ticked. The pane owns its scroll: the search block sticks to its top, the command bar sits under it.
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useSearchParams } from "react-router-dom";
import { FunnelIcon, XIcon } from "@phosphor-icons/react";
import { t } from "../../../../../src/i18n/index.ts";
import {
  COMMON_SEARCHES, DEFAULT_QUERY, itemOfValue, KINDS, parseItemQuery, presetOf, PRIORITIES, QUICK_VIEWS, STEPS, termValues, tokens, VIEWER_QUERY, withTerm, type Preset, type QueryKey, type QueryTerm,
} from "../../../../../src/core/item-query.ts";
import { useApi, useQuery } from "../../../api/client";
import type { ItemKey, ItemsRow, ViewLabel } from "../../../api/v2";
import { Button } from "../../../ui/atoms/Button";
import { Chip } from "../../../ui/atoms/Chip";
import { GithubButton } from "../../../ui/atoms/GithubButton";
import { Pending } from "../../../ui/atoms/Pending";
import { Input } from "../../../ui/atoms/Input";
import { Select } from "../../../ui/atoms/Select";
import { cn } from "../../../ui/cn";
import { ItemRef } from "../../../ui/molecules/ItemRef";
import { SearchField } from "../../../ui/molecules/SearchField";
import { Segmented } from "../../../ui/molecules/Segmented";
import { useUser } from "../../../shell/UserContext";
import { githubItemUrl } from "../../../lib/links";
import { openKey } from "./itemsUrl";
import { TextButton } from "../../../ui/atoms/TextButton";
import { RequestBox } from "./RequestBox";
import { RowFacts, Who } from "./RowFacts";
import { labelText } from "./StateLine";

const STATUSES: ViewLabel[] = ["Needs answer", "Working", "Waiting", "Waiting for author", "Not started", "On hold", "Backlog", "Merged", "Closed"];
const SORT_OPTIONS: [string, string][] = [
  ["updated", "Recently changed"], ["activity", "Recently updated on GitHub"], ["created", "Newest"], ["created-asc", "Oldest"], ["comments", "Most discussed"], ["priority", "Priority"], ["discord", "Discord mentions"],
];
const githubState = (r: ItemsRow) => (r.label === "Merged" ? "merged" : r.label === "Closed" ? "closed" : "open") as "open" | "merged" | "closed";

/** The quick view `q` is: the one with the most of its terms in `q`; null when none is. */
function quickOf(q: string): Preset | null {
  const have = new Set(tokens(q));
  let best: Preset | null = null;
  for (const v of QUICK_VIEWS) {
    const need = tokens(v.query);
    if (need.every((x) => have.has(x)) && (!best || need.length > tokens(best.query).length)) best = v;
  }
  return best;
}

const KEY_LABEL: Partial<Record<QueryKey, string>> = {
  type: "Type", state: "State", label: "Label", priority: "Priority", area: "Area", author: "Author", repo: "Repository", kind: "Kind", size: "Size", ci: "CI", autocraft: "AutoCraft", step: "Step",
  wait: "Waiting on", unmoved: "Unmoved for",
};
const VALUE_LABEL: Record<string, string> = { issue: "Issues", pr: "Pull requests", open: "Open", closed: "Closed", merged: "Merged", green: "passed", red: "failed", pending: "running" };
const FLAG_LABEL: Record<string, string> = {
  draft: "Drafts", ready: "Ready pull requests", outside: "Outside authors", mine: "Mine", asked: "Asks me", approved: "Approved for merge", duplicate: "Duplicates",
  security: "Security", stuck: "Stuck", stale: "Unchanged for days", "outside-held": "Held outside authors",
};
const HAS_LABEL: Record<string, string> = { pr: "linked item", label: "label", priority: "priority", area: "area", kind: "classification", discord: "Discord mention", response: "maintainer reply" };

/** A term in words: "Label: bug", "No label", "Not author: eve". */
function termLabel(term: QueryTerm): string {
  const vs = term.values;
  const not = (s: string) => (term.not ? t("Not {f}", { f: s }) : s);
  switch (term.key) {
    case "flag": return not(vs.map((v) => t(FLAG_LABEL[v] ?? v)).join(", "));
    case "has": return vs.map((v) => (term.not ? t("No {f}", { f: t(HAS_LABEL[v] ?? v) }) : t("Has {f}", { f: t(HAS_LABEL[v] ?? v) }))).join(", ");
    case "discord": return not(t("On Discord"));
    case "review": return not(t("Clean review"));
    case "kind": return not(t("{key}: {value}", { key: t("Kind"), value: vs.map((v) => KINDS[v] ?? v).join(", ") }));
    case "items": return not(vs.map((v) => { const i = itemOfValue(v); return i ? `${i.owner ? `${i.owner}/` : ""}${i.repo}#${i.number}` : v; }).join(", "));
    default: return not(t("{key}: {value}", { key: t(KEY_LABEL[term.key] ?? term.key), value: vs.map((v) => t(VALUE_LABEL[v] ?? v)).join(", ") }));
  }
}

type ActiveFilter = { key: string; label: string; without: string };

/** The qualifiers of `q` as removable filters, sort and the quick view's own terms aside. */
function activeFilters(q: string, skip: readonly string[]): ActiveFilter[] {
  const toks = tokens(q);
  const out: ActiveFilter[] = [];
  toks.forEach((tok, i) => {
    if (skip.includes(tok)) return;
    const p = parseItemQuery(tok);
    const term = p.terms.length === 1 ? p.terms[0]! : null;
    if (term) out.push({ key: `${i}`, label: termLabel(term), without: toks.filter((_, j) => j !== i).join(" ") });
  });
  return out;
}

/** A filter control: its visible label above a select. */
function FilterField({ label, value, onChange, options }: { label: string; value: string; onChange: (v: string) => void; options: [string, string][] }) {
  const id = useId();
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <label htmlFor={id} className="text-xs font-medium text-ink/70">{label}</label>
      <Select id={id} value={value} onChange={(e) => onChange(e.target.value)} className="w-full">
        {options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
      </Select>
    </div>
  );
}

/** A filter control for a value with many choices (labels, authors): free text that suggests the values the list shows, applied on Enter, blur or a pick. */
function FilterSuggest({ label, value, onChange, suggestions }: { label: string; value: string; onChange: (v: string) => void; suggestions: string[] }) {
  const id = useId();
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  const commit = (v: string) => { const n = v.trim(); if (n !== value) onChange(n); };
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <label htmlFor={id} className="text-xs font-medium text-ink/70">{label}</label>
      <Input id={id} list={`${id}-list`} value={text} placeholder={t("Any")} className="w-full"
        onChange={(e) => { setText(e.target.value); if (suggestions.includes(e.target.value)) commit(e.target.value); }}
        onBlur={() => commit(text)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); commit(text); } }} />
      <datalist id={`${id}-list`}>{suggestions.map((v) => <option key={v} value={v} />)}</datalist>
    </div>
  );
}

export type ItemsListProps = {
  /** The item open beside the list. */
  open: ItemKey | null;
  /** Narrow pane (phones, or under 520 px): rows use the narrow strip and leave out the GitHub button. */
  compact: boolean;
  /** Where a row's link goes: the item beside the list on desktop, its full page on phones. */
  hrefOf: (k: ItemKey) => string;
  /** j/k or arrows moved focus to a row while an item is open beside the list: open that row. */
  onMove?: (k: ItemKey) => void;
  /** `o` in the list: the open item's full page. */
  onFull?: () => void;
  /** Escape in the list: close the open item. */
  onClose?: () => void;
};

export function ItemsList({ open, compact, hrefOf, onMove, onFull, onClose }: ItemsListProps) {
  const [params, setParams] = useSearchParams();
  const user = useUser();
  const staff = user.role !== "viewer";
  const home = staff ? DEFAULT_QUERY : VIEWER_QUERY;
  const label = (params.get("label") as ViewLabel | null) ?? undefined;
  const q = params.get("q") ?? home;
  const [text, setText] = useState(q);
  useEffect(() => setText(q), [q]);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const api = useApi();
  const filter = { ...(label ? { label } : {}), ...(q ? { q } : {}) };
  const { data, error, refetch } = useQuery(`v2:items:${label ?? ""}:${q}`, (a) => a.v2.items(filter));
  // Later pages are fetched on request and kept beside the live first page; they restart when the filter changes.
  const [more, setMore] = useState<{ rows: ItemsRow[]; next: string | null } | null>(null);
  const [loading, setLoading] = useState(false);
  const list = useRef<HTMLUListElement>(null);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => { setMore(null); setPicked(new Set()); }, [label, q]);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const next = more ? more.next : data?.next ?? null;
  const loadMore = async (all: boolean) => {
    if (!next || loading) return;
    setLoading(true);
    try {
      let rowsNow = more?.rows ?? [];
      let cursor: string | null = next;
      for (let i = 0; cursor && (all ? i < 40 : i < 1); i++) {
        const r = await api.v2.items({ ...filter, cursor });
        rowsNow = [...rowsNow, ...r.rows];
        cursor = r.next;
      }
      setMore({ rows: rowsNow, next: cursor });
      return rowsNow;
    } finally {
      setLoading(false);
    }
  };
  const selectAll = async () => {
    const extra = next ? (await loadMore(true)) ?? more?.rows ?? [] : more?.rows ?? [];
    setPicked(new Set([...(data?.rows ?? []), ...extra].map((r) => openKey(r.item))));
  };
  const set = (patch: Record<string, string | null>) => {
    const n = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) v ? n.set(k, v) : n.delete(k);
    setParams(n, { replace: true });
  };
  const rows = useMemo(() => { const first = data?.rows ?? []; const seen = new Set(first.map((r) => openKey(r.item))); return [...first, ...(more?.rows ?? []).filter((r) => !seen.has(openKey(r.item)))]; }, [data, more]);
  const chosen = useMemo(() => rows.filter((r) => picked.has(openKey(r.item))).map((r) => r.item), [rows, picked]);
  const toggle = (k: string) => setPicked((p) => { const n = new Set(p); n.has(k) ? n.delete(k) : n.add(k); return n; });

  // j/k and arrows move focus between the rows' item links; with an item open, the focused row opens after a short pause.
  const onKey = (e: KeyboardEvent) => {
    const el = e.target as HTMLElement;
    if (e.metaKey || e.ctrlKey || e.altKey || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || (el.tagName === "INPUT" && (el as HTMLInputElement).type !== "checkbox")) return;
    if (e.key === "o" && open && onFull) { e.preventDefault(); onFull(); return; }
    if (e.key === "Escape" && open && onClose) { e.preventDefault(); onClose(); return; }
    const links = [...(list.current?.querySelectorAll<HTMLAnchorElement>("a[data-item]") ?? [])];
    const at = links.indexOf(document.activeElement as HTMLAnchorElement);
    if (e.key === "x" && at >= 0 && staff) { e.preventDefault(); toggle(links[at]!.dataset.item!); return; }
    // Arrows, Home and End move only from inside the rows, so the quick views and other controls keep their own arrow keys.
    const inRows = !!list.current?.contains(el);
    const to = e.key === "j" || (inRows && e.key === "ArrowDown") ? Math.min(at + 1, links.length - 1)
      : e.key === "k" || (inRows && e.key === "ArrowUp") ? Math.max(at - 1, 0)
      : inRows && e.key === "Home" ? 0 : inRows && e.key === "End" ? links.length - 1 : null;
    if (to === null || links.length === 0) return;
    e.preventDefault();
    links[to]!.focus();
    const row = rows.find((r) => openKey(r.item) === links[to]!.dataset.item);
    if (row && open && onMove) { window.clearTimeout(timer.current); timer.current = window.setTimeout(() => onMove(row.item), 250); }
  };

  if (!data) return <Pending error={error} />;
  const setQ = (v: string) => set({ q: v.trim() === home ? null : v.trim() });
  const quick = staff ? quickOf(q) : null;
  const chips = activeFilters(q, quick ? tokens(quick.query) : []);
  const one = (key: QueryKey) => termValues(q, key)[0] ?? "";
  const setOne = (key: QueryKey) => (v: string) => setQ(withTerm(q, key, v ? [v] : []));
  const parsed = parseItemQuery(q);
  const sort = `${parsed.sort.by}${parsed.sort.asc ? "-asc" : ""}`;
  const any: [string, string] = ["", t("Any")];
  // Merged and closed items are not open: picking either drops the open-state term.
  const setStatus = (v: string) => set({ label: v || null, ...(v === "Merged" || v === "Closed" ? { q: withTerm(q, "state", []) || null } : {}) });
  // Suggestions come from the rows loaded so far.
  const distinct = (xs: (string | null)[]) => [...new Set(xs.filter((x): x is string => !!x))].sort((a, b) => a.localeCompare(b));
  const labelChoices = distinct(rows.flatMap((r) => r.labels));
  const authorChoices = distinct(rows.map((r) => r.author));
  const openK = open ? openKey(open) : null;
  const filterCount = chips.length + (label ? 1 : 0);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto" onKeyDown={onKey}>
        <div className="sticky top-0 z-20 flex flex-col gap-2 border-b border-line bg-panel px-4 pb-3 pt-4">
          <h1 className="text-lg font-semibold">{t("Items")}</h1>
          <div className="flex gap-2">
            <div className="min-w-0 flex-1">
              <SearchField label={t("Search items")} placeholder={t("Words, refs or links, or is:open label:bug")} value={text} onChange={setText} onSubmit={(v) => setQ(v)} />
            </div>
            <Button icon={FunnelIcon} aria-expanded={filtersOpen} aria-controls="items-filters" aria-label={compact ? t("Filters") : undefined} onClick={() => setFiltersOpen(!filtersOpen)} className="max-md:h-11">
              {compact ? null : t("Filters")}
              {filterCount > 0 && <span className="num rounded-full bg-ink/10 px-1.5 text-2xs leading-4">{filterCount}</span>}
            </Button>
          </div>
          {staff && (
            <Segmented label={t("Quick views")} value={quick?.id ?? ""} onChange={(id) => setQ(QUICK_VIEWS.find((v) => v.id === id)!.query)}
              options={QUICK_VIEWS.map((v) => ({ value: v.id, label: t(v.label), count: data.presets[v.id] ?? 0 }))} />
          )}
          {filtersOpen && (
            <div id="items-filters" role="group" aria-label={t("Filters")} className={cn("grid grid-cols-2 gap-3 rounded border border-line bg-raised p-3", !compact && "sm:grid-cols-3")}>
              <FilterField label={t("Common searches")} value={COMMON_SEARCHES.find((c) => c === presetOf(q))?.id ?? ""}
                onChange={(id) => { const c = COMMON_SEARCHES.find((x) => x.id === id); if (c) setQ(c.query); }}
                options={[["", t("Choose")], ...COMMON_SEARCHES.map((c): [string, string] => [c.id, `${t(c.label)} (${data.presets[c.id] ?? 0})`])]} />
              <FilterField label={t("Repository")} value={one("repo")} onChange={setOne("repo")} options={[any, ...data.repos.map((r): [string, string] => [r, r])]} />
              <FilterField label={t("Type")} value={one("type")} onChange={setOne("type")} options={[any, ["issue", t("Issues")], ["pr", t("Pull requests")]]} />
              <FilterField label={t("Status")} value={label ?? ""} onChange={setStatus} options={[any, ...STATUSES.map((l): [string, string] => [l, `${labelText(l)} (${data.counts[l] ?? 0})`])]} />
              <FilterField label={t("State")} value={one("state")} onChange={setOne("state")} options={[any, ["open", t("Open")], ["closed", t("Closed")], ["merged", t("Merged")]]} />
              <FilterSuggest label={t("Label")} value={one("label")} onChange={setOne("label")} suggestions={labelChoices} />
              <FilterField label={t("Priority")} value={one("priority")} onChange={setOne("priority")} options={[any, ...PRIORITIES.map((p): [string, string] => [p, p])]} />
              <FilterSuggest label={t("Author")} value={one("author")} onChange={setOne("author")} suggestions={authorChoices} />
              <FilterField label={t("Step")} value={one("step")} onChange={setOne("step")} options={[any, ...Object.entries(STEPS).map(([v, l]): [string, string] => [v, t(l)])]} />
              <FilterField label={t("Discord")} value={one("discord")} onChange={setOne("discord")} options={[any, ["mentioned", t("Mentioned")]]} />
              <FilterField label={t("Sort")} value={sort} onChange={(v) => setQ(withTerm(q, "sort", v === "updated" ? [] : [v]))} options={SORT_OPTIONS.map(([v, l]): [string, string] => [v, t(l)])} />
            </div>
          )}
          {(chips.length > 0 || label) && (
            <ul className="flex flex-wrap gap-1.5" aria-label={t("Active filters")}>
              {label && (
                <li><Chip aria-label={t("{filter}, remove", { filter: labelText(label) })} onClick={() => set({ label: null })} className="max-md:h-11">{labelText(label)}<XIcon aria-hidden className="text-ink/60" /></Chip></li>
              )}
              {chips.map((c) => (
                <li key={c.key}><Chip aria-label={t("{filter}, remove", { filter: c.label })} onClick={() => setQ(c.without)} className="max-md:h-11">{c.label}<XIcon aria-hidden className="text-ink/60" /></Chip></li>
              ))}
            </ul>
          )}
          {data.unknown.length > 0 && <p className="text-sm text-warn">{t("Not applied: {terms}", { terms: data.unknown.join(" ") })}</p>}
        </div>
        {rows.length === 0 ? (
          <p className="py-8 text-center text-sm text-ink/60">{t("No items match.")}</p>
        ) : (
          <>
            {staff && (
              <div className="flex items-center gap-3 px-4 pt-2 text-sm">
                <TextButton disabled={loading} onClick={() => void selectAll()}>{next ? t("Select all in this result") : t("Select all")}</TextButton>
              </div>
            )}
            <ul ref={list} aria-label={t("Items")} className="divide-y divide-line">
              {rows.map((r) => {
                const k = openKey(r.item);
                const on = openK === k;
                return (
                  <li key={k} className={cn("relative flex items-start gap-3 px-4 py-2.5 hover:bg-ink/[0.03]", on && "bg-accent/10 shadow-[inset_3px_0_0_rgb(var(--st-accent-rgb))]")}>
                    {staff && (
                      <input type="checkbox" aria-label={t("Select {item}", { item: `${r.item.repo}#${r.item.number}` })} checked={picked.has(k)} onChange={() => toggle(k)}
                        className="relative z-10 mt-1 size-4 shrink-0 max-md:size-5" />
                    )}
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <ItemRef repo={r.item.repo} number={r.item.number} kind={r.kind} state={githubState(r)} draft={r.draft} title={r.title} href={hrefOf(r.item)} github={false} stretch current={on} dataItem={k} className="[&_a]:outline-offset-2" />
                      <RowFacts r={r} narrow={compact} hrefOf={hrefOf} />
                    </div>
                    {!compact && (
                      <div className="relative z-10 flex shrink-0 flex-col items-end gap-1.5 pt-0.5 text-xs text-ink/70">
                        <GithubButton href={r.url ?? githubItemUrl(r.item.repo, r.item.number, r.kind)} label={t("Open {item} on GitHub", { item: `${r.item.repo}#${r.item.number}` })} />
                        <Who r={r} />
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
            {next && (
              <div className="flex justify-center py-4">
                <Button disabled={loading} onClick={() => void loadMore(false)} className="max-md:h-11">{loading ? t("Loading") : t("Show more")}</Button>
              </div>
            )}
          </>
        )}
      </div>
      {chosen.length > 0 && (
        <section aria-label={t("Command for selected items")} className="shrink-0 border-t border-line-strong bg-raised px-4 py-3">
          <div className="mb-2 flex items-center gap-3 text-sm">
            <span className="font-medium">{t("{n} selected", { n: chosen.length })}</span>
            <TextButton onClick={() => setPicked(new Set())}>{t("Clear")}</TextButton>
          </div>
          <RequestBox items={chosen} label={t("Command for the selected items")} placeholder={t("merge, review, hold, backlog")} onDone={() => refetch()}
            quick={[{ text: "review", label: t("Review all") }, { text: "merge", label: t("Merge all"), confirm: chosen.length === 1 ? t("Merge 1 item") : t("Merge {n} items", { n: chosen.length }) }]} />
        </section>
      )}
    </div>
  );
}
