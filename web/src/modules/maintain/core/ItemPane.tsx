// The item pane: one component for the item beside the Items list (split) and for the item's full page. The header never
// scrolls: the item's ref as the heading, the GitHub button, Full page or Show list, Close in a split, the state line with the
// duplicates marker, and one line of facts (hidden on phones, where a back link leads to the list). The body below it: the chat
// beside the GitHub and Events dock from 760 px of pane width, tabs under that.
import type { KeyboardEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import { ArrowLeftIcon, ArrowsOutSimpleIcon, SidebarSimpleIcon, XIcon } from "@phosphor-icons/react";
import { t } from "../../../../../src/i18n/index.ts";
import { useQuery } from "../../../api/client";
import type { ItemKey } from "../../../api/v2";
import { Button } from "../../../ui/atoms/Button";
import { ButtonLink } from "../../../ui/atoms/ButtonLink";
import { GithubLinkButton } from "../../../ui/atoms/GithubButton";
import { cn } from "../../../ui/cn";
import { ItemRef } from "../../../ui/molecules/ItemRef";
import { githubItemUrl, itemPath } from "../../../lib/links";
import { usePref } from "../../../shell/layoutStorage";
import { useUser } from "../../../shell/UserContext";
import { useIsPhone, useWidth } from "../../../shell/useMedia";
import { Duplicates } from "./Duplicates";
import { ItemBody, type DockSide } from "./ItemBody";
import { StateLine } from "./StateLine";
import { RunnerReasons } from "./RunnerReasons";

export type ItemPaneProps = {
  item: ItemKey;
  /** split: beside the Items list; full: the item's page, `/items/:repo/:number`. */
  mode: "split" | "full";
  /** The item's full page: the heading's link and Full page. */
  fullHref: string;
  /** Split: the list without the item (Close). Full: the list with this item beside it (Show list), or on phones the list alone (back). */
  listHref: string;
  /** Split: Close or Esc; the list puts focus back on the item's row. */
  onClose?: () => void;
};

/** From this pane width the chat and the GitHub and Events dock sit side by side; under it they are tabs. */
const SIDE_BY_SIDE = 760;

export function ItemPane({ item, mode, fullHref, listHref, onClose }: ItemPaneProps) {
  const { repo, number } = item;
  const phone = useIsPhone();
  const nav = useNavigate();
  const { login } = useUser();
  const [bodyRef, width] = useWidth<HTMLDivElement>();
  const narrow = phone || width < SIDE_BY_SIDE;
  const [dockView, setDockView] = usePref<DockSide>(login, "item:dock:view", "github");
  const [dockOpen, setDockOpen] = usePref<boolean>(login, "item:dock:open", true);
  const { data, error, refetch } = useQuery(`v2:item:${repo}#${number}`, (a) => a.v2.item(repo, number));
  // A previous item's read is never shown for this one.
  const d = data && data.item.repo === repo && data.item.number === number ? data : null;

  const onKeyDown = (e: KeyboardEvent) => {
    const el = e.target as HTMLElement;
    if (el.closest("textarea, input, select, [contenteditable=true]") || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "Escape" && mode === "split" && onClose) { e.preventDefault(); onClose(); }
    else if (e.key === "o" && mode === "split") { e.preventDefault(); nav(fullHref); }
  };
  const close = (e: React.MouseEvent) => { if (onClose) { e.preventDefault(); onClose(); } };
  const state = d ? (d.label === "Merged" ? "merged" : d.label === "Closed" ? "closed" : "open") : null;
  const url = d ? d.url ?? githubItemUrl(repo, number, d.kind) : null;
  // Beside the list the page's heading is the list's; the item's is the next level.
  const Heading = mode === "split" ? "h2" : "h1";

  return (
    <section aria-labelledby="item-title" onKeyDown={onKeyDown} className="flex h-full min-h-0 flex-col bg-panel">
      <header className={cn("flex shrink-0 flex-col gap-1.5 border-b border-line px-4 pb-2.5 pt-3", mode === "full" && "lg:px-6")}>
        <div className="flex items-start gap-2">
          {phone && <Link to={listHref} aria-label={t("Back to items")} className="-ml-2 inline-flex size-11 shrink-0 items-center justify-center rounded text-ink/80 hover:bg-ink/[0.06]"><ArrowLeftIcon aria-hidden className="text-lg" /></Link>}
          <Heading id="item-title" className={cn("min-w-0 flex-1 font-semibold", phone ? "pt-2.5 text-sm" : "pt-1.5 text-base")}>
            <ItemRef repo={repo} number={number} kind={d?.kind} state={state} draft={d?.draft} title={d?.title} github={false} href={fullHref} />
          </Heading>
          <div className="flex shrink-0 items-center gap-1.5">
            {d && width > 0 && !narrow && !dockOpen && (
              <ButtonLink id="item-dock-reopen" onClick={() => setDockOpen(true)}>
                <SidebarSimpleIcon aria-hidden className="-scale-x-100" /><span className="max-xl:sr-only">{t("GitHub and Events")}</span>
              </ButtonLink>
            )}
            {url && <GithubLinkButton href={url} />}
            {!phone && mode === "split" && <ButtonLink to={fullHref} aria-label={t("Full page")} title={t("Full page (o)")}><ArrowsOutSimpleIcon aria-hidden /><span className="max-xl:sr-only">{t("Full page")}</span></ButtonLink>}
            {!phone && mode === "full" && <ButtonLink to={listHref}><SidebarSimpleIcon aria-hidden />{t("Show list")}</ButtonLink>}
            {mode === "split" && <ButtonLink to={listHref} onClick={close} className="px-2" aria-label={t("Close")} title={t("Close (Esc)")}><XIcon aria-hidden /></ButtonLink>}
          </div>
        </div>
        {d && <StateLine s={d}><Duplicates key={`${repo}#${number}`} items={d.duplicates} /><RunnerReasons key={`runners:${repo}#${number}`} items={d.runners} /></StateLine>}
        {d?.wait && (
          <p className="flex flex-wrap gap-x-2 gap-y-0.5 text-xs text-ink/70">
            <span>{d.wait.text}</span>
            {d.wait.order && <span className="text-ink/60">{d.wait.order}</span>}
          </p>
        )}
        {d && d.breaks.length > 0 && (
          <p className="text-xs text-ink/70">
            {t("Breaks: {list}.", { list: d.breaks.map((b) => (b.uses === 1 ? t("{consumer} (1 use)", { consumer: b.consumer }) : t("{consumer} ({uses} uses)", { consumer: b.consumer, uses: b.uses }))).join(", ") })}
          </p>
        )}
        {d && !phone && (d.people.approvedBy || d.weight !== 5 || d.link || d.head) && (
          <p className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-ink/60">
            {d.people.approvedBy && <span>{t("Approved for merge by {who}", { who: d.people.approvedBy })}</span>}
            {d.weight !== 5 && <span>{t("Weight {w}", { w: d.weight })}</span>}
            {d.link && <span>{d.kind === "pr" ? t("Fixes") : t("Implementation")}: <Link className="underline" to={itemPath(d.link.repo, d.link.number)}>{d.link.repo}#{d.link.number}</Link></span>}
            {d.head && <span className="code">{t("head {sha}", { sha: d.head.slice(0, 7) })}</span>}
          </p>
        )}
      </header>
      <div ref={bodyRef} className="min-h-0 flex-1">
        {d ? (width > 0 && <ItemBody d={d} me={login} narrow={narrow} dockView={dockView} onDockView={setDockView} dockOpen={dockOpen} onDockOpen={setDockOpen} onChange={refetch} />) : error ? (
          <div role="alert" className="flex flex-wrap items-center gap-3 p-4 text-sm">
            <span className="text-ink/80">{t("{item} is not tracked by AutoCraft, or you cannot see it.", { item: `${repo}#${number}` })}</span>
            <Button onClick={() => refetch()}>{t("Retry")}</Button>
          </div>
        ) : (
          <div aria-hidden className="flex flex-col gap-3 p-4">
            {[0, 1, 2].map((i) => <div key={i} className="h-4 rounded bg-ink/[0.06]" style={{ width: `${80 - i * 18}%` }} />)}
          </div>
        )}
      </div>
    </section>
  );
}
