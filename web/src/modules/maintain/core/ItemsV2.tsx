// The Items page: the list, and the item named by `?open=repo/number` beside it in a resizable split whose widths are kept per
// viewer. With nothing open the list is centred at a reading width. Phones show the list or the item, never both: a row opens
// the item's full page. The page never scrolls; the list and the item pane each scroll themselves.
import { useEffect, useMemo } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { Panel, PanelGroup } from "react-resizable-panels";
import { t } from "../../../../../src/i18n/index.ts";
import type { ItemKey } from "../../../api/v2";
import type { Command, ViewProps } from "../../../registry/types";
import { ResizeHandle } from "../../../ui/atoms/ResizeHandle";
import { cn } from "../../../ui/cn";
import { itemPath } from "../../../lib/links";
import { useShortcutHelp } from "../../../shell/keyboard";
import { LayoutBoundary } from "../../../shell/LayoutBoundary";
import { layoutStorage } from "../../../shell/layoutStorage";
import { useIsPhone, useWidth } from "../../../shell/useMedia";
import { ItemPane } from "./ItemPane";
import { ItemsList } from "./ItemsList";
import { openKey, openOf, rememberSearch, searchOf } from "./itemsUrl";

/** Under this width the list pane uses the narrow rows. */
const NARROW_LIST = 520;
const KEYS: Command[] = [
  { id: "items-next", keys: "j", label: "Next item", group: "Items" },
  { id: "items-prev", keys: "k", label: "Previous item", group: "Items" },
  { id: "items-tick", keys: "x", label: "Select the focused item", group: "Items" },
  { id: "items-close", keys: "escape", label: "Close the item", group: "Items" },
  { id: "items-full", keys: "o", label: "Full page of the open item", group: "Items" },
];

export function ItemsV2View({ user }: ViewProps) {
  const [params] = useSearchParams();
  const { pathname } = useLocation();
  const phone = useIsPhone();
  const nav = useNavigate();
  const storage = useMemo(() => layoutStorage(user.login), [user.login]);
  const [listRef, listWidth] = useWidth<HTMLDivElement>();
  const open = openOf(params.get("open"));
  useEffect(() => rememberSearch(params), [params]);
  useShortcutHelp(KEYS);

  const splitHref = (k: ItemKey) => `${pathname}${searchOf(params, k)}`;
  const closeHref = `${pathname}${searchOf(params, null)}`;
  const hrefOf = phone ? (k: ItemKey) => itemPath(k.repo, k.number) : splitHref;

  if (phone) {
    if (open) return <ItemPane key={openKey(open)} item={open} mode="full" fullHref={itemPath(open.repo, open.number)} listHref={closeHref} />;
    return <div className="h-full"><ItemsList open={null} compact hrefOf={hrefOf} /></div>;
  }

  const close = () => {
    if (!open) return;
    nav(closeHref);
    requestAnimationFrame(() => document.querySelector<HTMLElement>(`a[data-item="${CSS.escape(openKey(open))}"]`)?.focus());
  };
  const full = () => { if (open) nav(itemPath(open.repo, open.number)); };
  // One group whose list panel stays mounted when an item opens or closes, so the list keeps its scroll, pages and ticks.
  // The list panel's constraints never change: the library re-fits a panel whose constraints change in the same commit that
  // registers the item panel, while its layout still has one entry, and that asserts ("Previous layout not found").
  return (
    <>
      <p className="sr-only" aria-live="polite">{open ? t("Showing {item}", { item: `${open.repo}#${open.number}` }) : ""}</p>
      <LayoutBoundary autoSaveId="items:split" storage={storage}>
        {(gen) => (
        <PanelGroup key={gen} direction="horizontal" autoSaveId="items:split" storage={storage} className="h-full">
          <Panel id="list" order={0} defaultSize={open ? 34 : 100} minSize={22}>
            <div ref={listRef} className={cn("h-full", !open && "mx-auto max-w-4xl border-x border-line")}>
              <ItemsList open={open} compact={listWidth > 0 && listWidth < NARROW_LIST} hrefOf={hrefOf} onMove={(k) => nav(splitHref(k), { replace: true })} onFull={full} onClose={close} />
            </div>
          </Panel>
          {open && (
            <>
              <ResizeHandle label={t("Resize the item list")} />
              <Panel id="item" order={1} defaultSize={66} minSize={40}>
                <ItemPane key={openKey(open)} item={open} mode="split" fullHref={itemPath(open.repo, open.number)} listHref={closeHref} onClose={close} />
              </Panel>
            </>
          )}
        </PanelGroup>
        )}
      </LayoutBoundary>
    </>
  );
}
