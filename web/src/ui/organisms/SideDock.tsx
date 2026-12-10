import { useEffect, useMemo, useRef, type ReactNode } from "react";
import { Panel, PanelGroup, type ImperativePanelHandle } from "react-resizable-panels";
import { XIcon } from "@phosphor-icons/react";
import { ResizeHandle } from "../atoms/ResizeHandle";
import { Tabs } from "../molecules/Tabs";
import { layoutStorage } from "../../shell/layoutStorage";
import { t } from "../../../../src/i18n/index.ts";

export interface DockView<V extends string = string> {
  value: V;
  label: string;
  content: ReactNode;
  /** Percent of the width the dock takes the first time this view opens; the viewer's own width is kept after that. */
  defaultSize: number;
  count?: number;
}

interface DockProps<V extends string> {
  /** Names the dock in storage and in element ids; the control that reopens a closed dock has the id `${id}-reopen`. */
  id: string;
  login: string;
  main: ReactNode;
  /** The main column's tab when narrow. */
  mainLabel: string;
  views: DockView<V>[];
  /** Narrow: the main column and each view are tabs, `tab` the selected one. Wide: the dock sits beside the main column. */
  narrow: boolean;
  tab: V | "main";
  onTab: (v: V | "main") => void;
  /** Wide: the view the dock shows, and whether it is open. */
  view: V;
  onView: (v: V) => void;
  open: boolean;
  onOpen: (open: boolean) => void;
}

const MAIN_MIN = 35;
const DOCK_MIN = 25;

/**
 * A main column with a resizable dock beside it that switches between views; the dock's width is remembered per viewer and per
 * view, and it closes. Narrow, there is no dock: tabs switch between the main column and each view. The main column stays
 * mounted while another tab shows, so a draft in it survives.
 */
export function SideDock<V extends string>(p: DockProps<V>) {
  return p.narrow ? <NarrowTabs {...p} /> : <WideDock {...p} />;
}

function NarrowTabs<V extends string>({ id, main, mainLabel, views, tab, onTab }: DockProps<V>) {
  const current = tab === "main" ? null : views.find((v) => v.value === tab) ?? null;
  const options = [{ value: "main" as V | "main", label: mainLabel }, ...views.map((v) => ({ value: v.value as V | "main", label: v.label, count: v.count }))];
  return (
    <div className="flex h-full min-h-0 flex-col">
      <Tabs idBase={`${id}-narrow`} label={t("Item sections")} value={current ? current.value : "main"} options={options} onChange={onTab}
        className="shrink-0 bg-panel px-2 [&>button]:flex-1 [&>button]:justify-center" />
      <div role="tabpanel" id={`${id}-narrow-panel-main`} aria-labelledby={`${id}-narrow-tab-main`} hidden={!!current} className="min-h-0 flex-1">
        {main}
      </div>
      {current && (
        <div role="tabpanel" id={`${id}-narrow-panel-${current.value}`} aria-labelledby={`${id}-narrow-tab-${current.value}`} className="min-h-0 flex-1">
          {current.content}
        </div>
      )}
    </div>
  );
}

function WideDock<V extends string>({ id, login, main, views, view, onView, open, onOpen }: DockProps<V>) {
  const storage = useMemo(() => layoutStorage(login), [login]);
  const current = views.find((v) => v.value === view) ?? views[0]!;
  const sideBox = useRef<HTMLDivElement>(null);
  const sidePanel = useRef<ImperativePanelHandle>(null);
  // Each view keeps its own width. One panel group serves every view, so the tab bar keeps focus while the width swaps.
  const widthKey = (v: string) => `dock:${id}:width:${v}`;
  const widthOf = (v: DockView<V>) => {
    const n = Number(storage.getItem(widthKey(v.value)));
    return n >= DOCK_MIN && n <= 100 - MAIN_MIN ? n : v.defaultSize;
  };
  const shown = useRef(current.value);
  useEffect(() => {
    shown.current = current.value;
    sidePanel.current?.resize(widthOf(current));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current.value]);
  // Opening or closing moves focus to where the control went (the dock, or the header's reopen control); the first render leaves focus alone.
  const was = useRef(open);
  useEffect(() => {
    if (was.current === open) return;
    was.current = open;
    if (open) sideBox.current?.focus();
    else document.getElementById(`${id}-reopen`)?.focus();
  }, [open, id]);

  return (
    <PanelGroup direction="horizontal" className="h-full min-h-0">
      <Panel id="main" order={0} defaultSize={open ? 100 - widthOf(current) : 100} minSize={MAIN_MIN} className="min-w-0">
        {main}
      </Panel>
      {open && <ResizeHandle label={t("Resize the GitHub and Events pane")} />}
      {open && <Panel ref={sidePanel} id="side" order={1} defaultSize={widthOf(current)} onResize={(size) => storage.setItem(widthKey(shown.current), String(Math.round(size * 10) / 10))}
        minSize={DOCK_MIN} maxSize={100 - MAIN_MIN} className="min-w-0">
        <div ref={sideBox} tabIndex={-1} aria-label={t("GitHub and Events")} role="region" className="flex h-full min-h-0 flex-col border-l border-line bg-bg/40 outline-none">
          <div className="flex shrink-0 items-center border-b border-line pr-1">
            <Tabs idBase={`${id}-side`} label={t("Beside the chat")} value={current.value} options={views.map((v) => ({ value: v.value, label: v.label, count: v.count }))}
              onChange={onView} className="min-w-0 flex-1 border-b-0 px-1" />
            <button type="button" onClick={() => onOpen(false)} aria-label={t("Close the GitHub and Events pane")} title={t("Close the pane")}
              className="flex size-10 shrink-0 items-center justify-center rounded text-ink/70 hover:bg-ink/5 hover:text-ink">
              <XIcon aria-hidden />
            </button>
          </div>
          <div role="tabpanel" id={`${id}-side-panel-${current.value}`} aria-labelledby={`${id}-side-tab-${current.value}`} className="min-h-0 flex-1">
            {current.content}
          </div>
        </div>
      </Panel>}
    </PanelGroup>
  );
}
