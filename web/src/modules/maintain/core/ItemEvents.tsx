// The item's Events: every entry of its log oldest first with day dividers, filtered to People, AutoCraft or GitHub, with
// bookkeeping folded behind one toggle. A task unfolds its runs (try, Task Runner, model, turns, time, cost); failure text and the
// transcript link show only when the read carries them (staff). The header holds the filter and the item's total cost.
import { Fragment, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { CaretDownIcon, CaretRightIcon, GearSixIcon, GithubLogoIcon, UserIcon, type Icon as PhosphorIcon } from "@phosphor-icons/react";
import { t } from "../../../../../src/i18n/index.ts";
import type { EventGroup, ItemEntry } from "../../../api/v2";
import { clock, span } from "../../../lib/format";
import { Button } from "../../../ui/atoms/Button";
import { TextButton } from "../../../ui/atoms/TextButton";
import { Th } from "../../../ui/atoms/Th";
import { Logo } from "../../../ui/atoms/Logo";
import { cn } from "../../../ui/cn";
import { Segmented } from "../../../ui/molecules/Segmented";
import { safeHref } from "../../../ui/safeHref";
import { costText, viaWords, withDays } from "./logParts";

type Filter = "all" | "people" | "autocraft" | "github";
/** The most earlier pages read to find the entry `event=` names. */
const FOCUS_PAGES = 5;
const ICON: Record<EventGroup, PhosphorIcon | "logo"> = { people: UserIcon, autocraft: "logo", github: GithubLogoIcon, bookkeeping: GearSixIcon };

export function ItemEvents({ entries, cost, costUnreported, focus, hasOlder, loadingOlder, onOlder }: {
  entries: ItemEntry[];
  cost: number;
  /** Turns of the item's runs that reported no cost. */
  costUnreported?: number;
  /** The entry to scroll to and unfold (`event=` in the URL). */
  focus: string | null;
  hasOlder: boolean;
  loadingOlder: boolean;
  onOlder: () => void;
}) {
  const [filter, setFilter] = useState<Filter>("all");
  const [books, setBooks] = useState(false);
  const [opened, setOpened] = useState<Set<string>>(() => new Set(focus ? [focus] : []));
  const box = useRef<HTMLDivElement>(null);
  const target = focus ? entries.find((e) => e.id === focus) : undefined;
  const loaded = !!target;
  useEffect(() => {
    if (!focus || !target) return;
    setFilter("all");
    if (target.group === "bookkeeping") setBooks(true);
    setOpened((o) => new Set(o).add(focus));
    requestAnimationFrame(() => box.current?.querySelector(`[data-event="${CSS.escape(focus)}"]`)?.scrollIntoView({ block: "center" }));
  }, [focus, loaded]); // eslint-disable-line react-hooks/exhaustive-deps
  // An entry on an earlier page: read a few pages back for it, never the whole log for an id that is not there.
  const pagesFor = useRef<{ focus: string | null; read: number }>({ focus: null, read: 0 });
  useEffect(() => {
    if (pagesFor.current.focus !== focus) pagesFor.current = { focus, read: 0 };
    if (!focus || loaded || !hasOlder || loadingOlder || pagesFor.current.read >= FOCUS_PAGES) return;
    pagesFor.current.read += 1;
    onOlder();
  }, [focus, loaded, hasOlder, loadingOlder]); // eslint-disable-line react-hooks/exhaustive-deps
  const bookCount = entries.filter((e) => e.group === "bookkeeping").length;
  const rows = entries.filter((e) => (e.group === "bookkeeping" ? books && filter === "all" : filter === "all" || e.group === filter));
  const toggle = (id: string) => setOpened((o) => { const n = new Set(o); n.has(id) ? n.delete(id) : n.add(id); return n; });

  return (
    <div ref={box} className="h-full overflow-y-auto" tabIndex={-1}>
      <div className="sticky top-0 z-10 flex flex-wrap items-center gap-2 border-b border-line bg-panel px-4 py-2">
        <Segmented label={t("Show events")} value={filter} onChange={setFilter}
          options={[{ value: "all", label: t("All") }, { value: "people", label: t("People") }, { value: "autocraft", label: "AutoCraft" }, { value: "github", label: t("GitHub") }]} />
        <span className="flex-1" />
        <span className="num text-xs text-ink/75">{t("Cost {sum}", { sum: costText(cost, costUnreported) })}</span>
      </div>
      {hasOlder && <div className="flex justify-center px-4 pt-2"><Button onClick={onOlder} loading={loadingOlder}>{t("Show earlier events")}</Button></div>}
      <ol aria-label={t("Events")} className="flex flex-col px-4 py-2">
        {rows.length === 0 && <li className="py-2 text-sm text-ink/60">{t("No events.")}</li>}
        {withDays(rows, (e) => <EventLine key={e.id} e={e} open={opened.has(e.id)} focused={focus === e.id} onToggle={() => toggle(e.id)} />)}
      </ol>
      {filter === "all" && bookCount > 0 && (
        <div className="px-4 pb-4">
          <TextButton onClick={() => setBooks(!books)} aria-pressed={books} className="text-xs">
            {books ? t("Hide {n} bookkeeping events", { n: bookCount }) : t("Show {n} bookkeeping events", { n: bookCount })}
          </TextButton>
        </div>
      )}
    </div>
  );
}

function EventLine({ e, open, focused, onToggle }: { e: ItemEntry; open: boolean; focused: boolean; onToggle: () => void }) {
  const Icon = ICON[e.group];
  const runs = e.kind === "task" ? e.runs : [];
  const url = (e.kind === "write" || e.kind === "github") ? e.url : null;
  return (
    <li data-event={e.id} className={cn("flex flex-col border-b border-line py-1.5 last:border-b-0", focused && "-mx-2 rounded bg-accent/10 px-2")}>
      <div className="flex items-start gap-2 text-sm">
        <span className="num w-10 shrink-0 pt-px text-xs text-ink/60">{clock(e.at)}</span>
        <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center">{Icon === "logo" ? <Logo size={14} /> : <Icon aria-hidden className="text-ink/60" />}</span>
        <span className="min-w-0 flex-1 break-words">
          {e.kind === "said" ? (
            <>
              <span className="font-medium">{e.actor ?? t("Someone")}</span> <span className="text-ink/65">{viaWords(e.via)}</span>: <span className="whitespace-pre-wrap">“{e.text}”</span>
              <span className="block text-ink/70">
                {e.to ? t("A note to {people}. It runs nothing.", { people: e.to.map((x) => `@${x}`).join(", ") }) : e.waiting ? t("Waiting for a Task Runner") : e.reply}
              </span>
            </>
          ) : (
            <>
              <span className={e.group === "bookkeeping" ? "text-ink/65" : e.group === "autocraft" ? "text-accent-ink" : ""}>{e.line}</span>
              {e.kind === "question" && e.question.state === "answered" && e.question.answeredBy && (
                <span className="block text-ink/70">{t("Answered by {who}", { who: e.question.answeredBy })}{e.question.answerText ? `: “${e.question.answerText}”` : ""}</span>
              )}
              {e.kind === "question" && e.question.state === "withdrawn" && <span className="block text-ink/70">{t("Withdrawn")}{e.question.withdrawnWhy ? `: ${e.question.withdrawnWhy}` : ""}</span>}
              {e.kind === "task" && e.task.summary && <span className="block text-ink/70">{e.task.summary}</span>}
              {e.kind === "write" && e.error && <span className="block text-bad">{e.error}</span>}
              {url && <a href={safeHref(url)} target="_blank" rel="noopener noreferrer" className="ml-1 text-xs text-accent-ink underline">{t("Open on GitHub")}</a>}
            </>
          )}
        </span>
        {((e.cost ?? 0) > 0 || !!e.costUnreported) && <span className="num shrink-0 text-xs text-ink/75">{costText(e.cost ?? 0, e.costUnreported)}</span>}
        {runs.length > 0 && (
          <button type="button" aria-expanded={open} aria-controls={`runs-${e.id}`} onClick={onToggle} aria-label={t("{n} runs of {what}", { n: runs.length, what: e.line })}
            className="inline-flex shrink-0 items-center gap-1 rounded px-1 text-xs text-ink/65 hover:bg-ink/[0.06] hover:text-ink max-md:min-h-11">
            {open ? <CaretDownIcon aria-hidden /> : <CaretRightIcon aria-hidden />}{runs.length === 1 ? t("1 run") : t("{n} runs", { n: runs.length })}
          </button>
        )}
      </div>
      {open && runs.length > 0 && (
        <div id={`runs-${e.id}`} className="ml-12 mt-1 overflow-x-auto">
          <table className="w-full min-w-[22rem] text-xs">
            <thead className="text-left text-ink/60">
              <tr><Th className="h-auto px-0 pr-2">{t("Try")}</Th><Th className="h-auto px-0 pr-2">{t("Task Runner")}</Th><Th className="h-auto px-0 pr-2">{t("Model")}</Th><Th className="h-auto px-0 pr-2">{t("Turns")}</Th><Th className="h-auto px-0 pr-2">{t("Time")}</Th><Th className="h-auto px-0 pr-2" right>{t("Cost")}</Th></tr>
            </thead>
            <tbody>
              {runs.map((r) => (
                <Fragment key={r.id}>
                  <tr className="align-top text-ink/80">
                    <td className="num">{r.try}</td>
                    <td>{r.runner ?? "–"}</td>
                    <td>{r.model ?? "–"}</td>
                    <td className="num">{r.turns}{r.toolCalls !== undefined && r.durationMs === null && t(" · {n} tool calls", { n: r.toolCalls })}</td>
                    <td>
                      {r.durationMs !== null ? span(r.durationMs) : t("running")}
                      {r.durationMs === null && r.progress && <span className="block max-w-[10rem] break-words text-ink/65">{r.progress}</span>}
                    </td>
                    <td className="num text-right">{costText(r.cost, r.costUnreported)}</td>
                  </tr>
                  {r.durationMs === null && r.preparing && (
                    <tr><td colSpan={6} className="truncate pb-1 text-ink/65">{r.preparing === "packages" ? t("Preparing workspace: installing packages") : t("Preparing workspace")}</td></tr>
                  )}
                </Fragment>
              ))}
              {runs.filter((r) => r.error || r.agentRun).map((r) => (
                <tr key={`x${r.id}`}>
                  <td colSpan={6} className="pt-1 text-ink/75">
                    {r.error && <span className="block break-words text-bad">{t("Try {n}", { n: r.try })}: {r.error}</span>}
                    {r.agentRun && <Link to={`/agents/${r.agentRun}/transcript`} className="text-accent-ink underline">{t("Transcript of try {n}", { n: r.try })}</Link>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </li>
  );
}
