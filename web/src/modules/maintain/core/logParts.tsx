// Pieces the item's chat and Events share: day dividers, the surface a person wrote on, and money.
import { t } from "../../../../../src/i18n/index.ts";
import type { ItemEntry } from "../../../api/v2";

export const dayOf = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });

export function DayDivider({ at }: { at: string }) {
  return (
    <li aria-hidden className="flex items-center gap-3 py-1 text-2xs font-medium uppercase tracking-wide text-ink/55">
      <span className="h-px flex-1 bg-line" />{dayOf(at)}<span className="h-px flex-1 bg-line" />
    </li>
  );
}

/** Calls `row` for each entry with a day divider before the first entry of each day. */
export function withDays<T extends { id: string; at: string }>(rows: T[], row: (r: T) => React.ReactNode): React.ReactNode[] {
  let last = "";
  return rows.flatMap((r) => {
    const d = dayOf(r.at);
    const div = d !== last ? [<DayDivider key={`day-${r.id}`} at={r.at} />] : [];
    last = d;
    return [...div, row(r)];
  });
}

const VIA: Record<string, string> = { dashboard: "in the dashboard", github: "on GitHub", discord: "on Discord", agent: "from an agent", cli: "from the command line" };
/** "on GitHub", "on Discord"; empty for AutoCraft's own sources. */
export const viaWords = (via: string | null) => (via && VIA[via] ? t(VIA[via]!) : "");

export { costText, money } from "../../../lib/format";

/** The entries of every loaded page, oldest first; pages arrive newest first, and a page boundary may repeat an entry. */
export function entriesOf(pages: { entries: ItemEntry[] }[] | undefined): ItemEntry[] {
  if (!pages) return [];
  const seen = new Set<string>();
  const out: ItemEntry[] = [];
  for (const p of [...pages].reverse()) for (const e of p.entries) if (!seen.has(e.id)) { seen.add(e.id); out.push(e); }
  return out;
}
